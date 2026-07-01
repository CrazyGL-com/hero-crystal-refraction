import { jsx as _jsx, Fragment as _Fragment, jsxs as _jsxs } from "react/jsx-runtime";
import * as React from 'react';
import CrazyGLWrapper, { useContent, useHeroAnimationFrame, useHeroReady } from '@crazygl/core';
import metadata from './metadata.json';
import './style.css';
/* ─────────────────────────────────────────────────────────────────────────
   Crystal Refraction Field — drifting octahedral gems.

   Physics statement
     Each crystal is a transparent dielectric with IOR ≈ 1.55 (typical for
     glass / quartz). Light from the bg refracts at the entry face,
     travels inside, refracts again at the exit face. For visual fidelity
     we use the SAME approximation as glass-panels: bend the bg-sample
     UV by the surface gradient (here from the SDF normal), with per-
     channel offset for chromatic dispersion. The background is drawn
     directly behind, then for each ray-hit fragment the bg sample is
     SHIFTED in the direction of the surface normal by an amount that
     scales with refraction strength.

   Algorithm
     - SDF of the scene: union of N octahedron SDFs (iq's sdOctahedron),
       each rotated and translated by sin/cos drift functions of time.
     - Ray march to find first hit; compute normal via tetrahedral taps.
     - Per-channel sample bg at sUV + N.xy * (refraction + ±dispersion).
     - Add Phong specular + Fresnel rim tinted by the rim colour.
     - Misses just show the background.

   Reference
     - Inigo Quilez sdOctahedron + tetrahedral normals.
     - Skill catalog: glass-panels physics for chromatic dispersion.

   Coordinate spaces
     fragUV — aspect-corrected centred [-aspect/2..aspect/2] × [-0.5..0.5]
     world  — origin centred; camera at (0,0,3.6); ray direction = (fragUV*1.6, -1.6).
     bg UV — sUV = fragCoord / resolution, sampled with vertical flip in helper.
   ───────────────────────────────────────────────────────────────────────── */
// Compile-time hard cap. The actual number of crystals at runtime is
// `u_count`; the loop iterates up to N_CRYSTALS_MAX and breaks early.
const N_CRYSTALS_MAX = 10;
const VERT = `#version 300 es
in vec2 a_position;
void main() { gl_Position = vec4(a_position, 0.0, 1.0); }`;
const FRAG = `#version 300 es
precision highp float;
out vec4 outColor;

uniform sampler2D u_bg;
uniform vec2  u_resolution;
uniform vec2  u_bgSize;
uniform float u_time;
uniform vec2  u_input;
uniform float u_inputActive;
uniform vec3  u_tint;
uniform vec3  u_rim;
uniform float u_refraction;
uniform float u_chromatic;
uniform float u_fresnel;
uniform float u_crystalSize;
uniform float u_speed;
// Crystal group placement / shape.
uniform vec2  u_centerXY;       // group centre in fragUV-ish space
uniform float u_orbitRadius;    // distance from group centre to each crystal
uniform float u_orbitTilt;      // 0..1 — Z compression of the orbit
                                //   1 = circle viewed face-on, 0 = nearly flat ellipse
uniform float u_radiusJitter;   // per-crystal radial wobble amplitude
uniform float u_bobAmount;      // vertical bob amplitude
uniform float u_count;          // active crystal count (≤ N_CRYSTALS_MAX)
uniform float u_orbitSpeed;     // additional multiplier on the group's rotation rate
uniform float u_spinSpeed;      // additional multiplier on each crystal's own spin

// Cover-fit (object-fit: cover) UV remap. The image gets uniformly scaled
// to the SHORTER axis of the canvas, the longer axis is cropped to the
// canvas aspect, content stays centred. Without this the texture stretched
// to fill the canvas and natural-aspect bgs (photos, HDRIs) look distorted.
vec2 coverUV(vec2 uv) {
	float bgAspect = u_bgSize.x / max(u_bgSize.y, 1.0);
	float canvasAspect = u_resolution.x / max(u_resolution.y, 1.0);
	vec2 scale = vec2(1.0);
	if (bgAspect > canvasAspect) {
		scale.x = canvasAspect / bgAspect;
	} else {
		scale.y = bgAspect / canvasAspect;
	}
	return (uv - 0.5) * scale + 0.5;
}

vec3 sampleBG(vec2 uv) {
	vec2 c = coverUV(uv);
	c = clamp(c, 0.0, 1.0);
	return texture(u_bg, vec2(c.x, 1.0 - c.y)).rgb;
}

// Octahedron SDF (iq).
float sdOcta(vec3 p, float s) {
	p = abs(p);
	return (p.x + p.y + p.z - s) * 0.57735027;
}

mat3 rotY(float a) { float c=cos(a),s=sin(a); return mat3(c,0,-s, 0,1,0, s,0,c); }
mat3 rotX(float a) { float c=cos(a),s=sin(a); return mat3(1,0,0, 0,c,s, 0,-s,c); }

// Crystal positions + rotations animated over time.
//
// World-space group centre comes from u_centerXY (X, Y) at world depth
// matching the fragUV centre. Each crystal i rides an elliptical orbit
// at angle (2π*i/N + t·orbitSpeed). The orbit is a circle in the xy
// plane scaled by u_orbitTilt in Z (1 = round circle, 0 = pure xy
// motion no depth) — gives the user control over how 3D the group
// looks.  Per-crystal radius wobble + vertical bob add organic
// variation; both are amplitude-driven so the user can dial them out.
vec3 crystalPos(int i) {
	float t = u_time * u_speed;
	float fi = float(i);
	float n = max(1.0, u_count);
	float baseAng = fi * (6.2831853 / n);
	float ang = baseAng + t * u_orbitSpeed;
	float radius = u_orbitRadius + u_radiusJitter * sin(t * 0.31 + fi * 1.7);
	float bob = u_bobAmount * sin(t * 0.45 + fi * 0.8);
	// Group centre — interpret u_centerXY in fragUV-ish space (matches the
	// camera's projection scale: ray dir = vec3(fragUV * 1.6, -1.6) so
	// world XY ≈ fragUV * (depth / 1.6) * 1.6 ≈ fragUV * depth at the
	// camera's focal distance ~3.6.  Multiplying by 2.0 keeps the slider's
	// -0.6..0.6 range covering most of the visible frame).
	vec3 groupCentre = vec3(u_centerXY.x * 2.0, u_centerXY.y * 1.6, 0.0);
	return groupCentre + vec3(
		cos(ang) * radius,
		bob,
		sin(ang) * radius * u_orbitTilt
	);
}

float sceneSDF(vec3 p) {
	float d = 1e9;
	int count = int(u_count);
	for (int i = 0; i < ${N_CRYSTALS_MAX}; i++) {
		if (i >= count) break;
		vec3 c = crystalPos(i);
		float fi = float(i);
		mat3 R = rotY(u_time * u_speed * u_spinSpeed * 0.6 + fi * 0.7) *
		         rotX(u_time * u_speed * u_spinSpeed * 0.4 + fi * 1.3);
		vec3 q = R * (p - c);
		d = min(d, sdOcta(q, u_crystalSize));
	}
	return d;
}

vec3 calcNormal(vec3 p) {
	const float e = 0.0015;
	vec2 k = vec2(1.0, -1.0);
	return normalize(
		k.xyy * sceneSDF(p + k.xyy * e) +
		k.yyx * sceneSDF(p + k.yyx * e) +
		k.yxy * sceneSDF(p + k.yxy * e) +
		k.xxx * sceneSDF(p + k.xxx * e)
	);
}

void main() {
	vec2 res = u_resolution;
	vec2 fragUV = (gl_FragCoord.xy - 0.5 * res) / min(res.x, res.y);
	vec2 sUV = gl_FragCoord.xy / res;

	// Background — direct draw (sampled at screen UV).
	vec3 col = sampleBG(sUV);

	vec3 ro = vec3(0.0, 0.0, 3.6);
	if (u_inputActive > 0.5) {
		vec2 ptr = (u_input - 0.5) * 2.0;
		ro.xy += ptr * 0.18;
	}
	vec3 rd = normalize(vec3(fragUV * 1.6, -1.6));

	// Bounding sphere — group centre at u_centerXY*scale, radius covers
	// orbitRadius + jitter + crystal half-extent + slack. We move the
	// sphere to the group centre so the early-out stays tight regardless
	// of where the user positions the cluster.
	vec3 groupCentre = vec3(u_centerXY.x * 2.0, u_centerXY.y * 1.6, 0.0);
	float boundR = u_orbitRadius + u_radiusJitter + u_crystalSize + 0.25
	             + abs(u_bobAmount);
	vec3 L = ro - groupCentre;
	float b = dot(rd, -L);
	float c2 = dot(L, L) - boundR * boundR;
	float disc = b * b - c2;
	bool hit = false;
	float t = 0.0;
	if (disc > 0.0) {
		t = max(0.0, b - sqrt(disc) - 0.05);
		for (int i = 0; i < 64; i++) {
			vec3 p = ro + rd * t;
			float d = sceneSDF(p);
			if (d < 0.002) { hit = true; break; }
			if (t > 8.0) break;
			t += d * 0.92;
		}
	}

	if (hit) {
		vec3 p = ro + rd * t;
		vec3 N = calcNormal(p);
		vec3 V = -rd;
		float ndv = max(0.0, dot(N, V));
		float fres = pow(1.0 - ndv, 5.0);

		// Per-channel refraction. The refraction OFFSET in screen-UV space
		// is N.xy times a magnitude; r/g/b each shift slightly for
		// dispersion, just like glass-panels.
		vec2 pxToUV = 1.0 / res;
		float baseAmt = u_refraction * 60.0;          // canvas pixels at full normal
		vec2 baseOff  = N.xy * baseAmt * pxToUV;
		vec2 chrOff   = N.xy * u_chromatic * 18.0 * pxToUV;
		vec3 refr = vec3(
			sampleBG(sUV + baseOff + chrOff).r,
			sampleBG(sUV + baseOff).g,
			sampleBG(sUV + baseOff - chrOff).b
		);

		// Tint refr by crystal colour — dielectrics add a subtle hue.
		refr *= u_tint;

		// Phong specular from a key light.
		vec3 sunDir = normalize(vec3(0.4, 0.7, 0.5));
		vec3 H = normalize(V + sunDir);
		float spec = pow(max(0.0, dot(N, H)), 120.0);
		refr += vec3(1.0) * spec * 1.3;

		// Fresnel rim tinted by rimColor — thin rainbow halo at silhouette.
		refr += u_rim * fres * 0.45 * u_fresnel;

		col = refr;
	}

	// Vignette + grain.
	float r = length(fragUV);
	col *= 1.0 - smoothstep(0.6, 1.4, r) * 0.42;
	// Grain — needs proper x/y mixing or g.x stays a function of x alone,
	// which paints subtle vertical lines on a static bg. PCG2D-style
	// cross-axis blend after the multiply fixes that.
	uvec2 g = uvec2(gl_FragCoord.xy) ^ uvec2(uint(u_time * 71.41));
	g = g * 1664525u + 1013904223u;
	g.x += g.y * 1664525u; g.y += g.x * 1664525u; g ^= (g >> 16u);
	col += (float(g.x & 0xFFu) / 255.0 - 0.5) * 0.012;

	outColor = vec4(clamp(col, 0.0, 1.0), 1.0);
}`;
function makeFallbackBG(c1, c2, c3) {
    const W = 1280, H = 800;
    const cv = document.createElement('canvas');
    cv.width = W;
    cv.height = H;
    const ctx = cv.getContext('2d');
    const grad = ctx.createLinearGradient(0, 0, W, H);
    grad.addColorStop(0, c1);
    grad.addColorStop(0.5, c2);
    grad.addColorStop(1, c3);
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, W, H);
    for (const [x, y, r, color] of [
        [W * 0.18, H * 0.72, 360, c1],
        [W * 0.82, H * 0.18, 320, c3],
        [W * 0.5, H * 0.5, 280, c2],
    ]) {
        const g = ctx.createRadialGradient(x, y, 0, x, y, r);
        g.addColorStop(0, color);
        g.addColorStop(1, color + '00');
        ctx.fillStyle = g;
        ctx.fillRect(0, 0, W, H);
    }
    return cv;
}
function compile(gl, t, s) {
    const sh = gl.createShader(t);
    gl.shaderSource(sh, s);
    gl.compileShader(sh);
    if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
        console.error('[crystal-refraction]', gl.getShaderInfoLog(sh));
        throw new Error('compile');
    }
    return sh;
}
function CrystalHero(props) {
    const { size, input, reducedMotion, backgroundImage = 'https://crazygl.com/samples/nature4.avif', bgFallbackA = '#1a0d3d', bgFallbackB = '#3a1670', bgFallbackC = '#06081a', tint = '#dde7ff', rimColor = '#ffd1ff', refraction = 1, chromatic = 1, fresnel = 1, crystalSize = 0.32, speed = 0.4, 
    // Group placement / orbit shape.
    centerX = 0, centerY = 0, orbitRadius = 0.55, orbitTilt = 0.7, radiusJitter = 0.18, bobAmount = 0.10, crystalCount = 6, orbitSpeed = 0.18, spinSpeed = 1, } = props;
    const content = useContent(props);
    const canvasRef = React.useRef(null);
    const glRef = React.useRef(null);
    const programRef = React.useRef(null);
    const uRef = React.useRef({});
    const bgTexRef = React.useRef(null);
    const bgSizeRef = React.useRef({ w: 1280, h: 800 });
    const [assetsReady, setAssetsReady] = React.useState(false);
    useHeroReady(props, { until: assetsReady });
    // Kick the background download off during render — as early as possible —
    // so the network fetch overlaps WebGL context creation + shader compile.
    const bgImgRef = React.useRef(null);
    if (backgroundImage && !bgImgRef.current && typeof Image !== 'undefined') {
        const img = new Image();
        img.crossOrigin = 'anonymous';
        img.src = backgroundImage;
        bgImgRef.current = img;
    }
    React.useEffect(() => {
        const c = canvasRef.current;
        if (!c)
            return;
        const gl = c.getContext('webgl2', { antialias: false, alpha: false });
        if (!gl)
            return;
        glRef.current = gl;
        try {
            const p = gl.createProgram();
            gl.attachShader(p, compile(gl, gl.VERTEX_SHADER, VERT));
            gl.attachShader(p, compile(gl, gl.FRAGMENT_SHADER, FRAG));
            gl.linkProgram(p);
            if (!gl.getProgramParameter(p, gl.LINK_STATUS))
                throw new Error('link');
            programRef.current = p;
            const buf = gl.createBuffer();
            gl.bindBuffer(gl.ARRAY_BUFFER, buf);
            gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
            const loc = gl.getAttribLocation(p, 'a_position');
            gl.enableVertexAttribArray(loc);
            gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
            for (const n of [
                'u_bg', 'u_resolution', 'u_bgSize', 'u_time', 'u_input', 'u_inputActive',
                'u_tint', 'u_rim', 'u_refraction', 'u_chromatic', 'u_fresnel',
                'u_crystalSize', 'u_speed',
                'u_centerXY', 'u_orbitRadius', 'u_orbitTilt', 'u_radiusJitter',
                'u_bobAmount', 'u_count', 'u_orbitSpeed', 'u_spinSpeed',
            ]) {
                uRef.current[n] = gl.getUniformLocation(p, n);
            }
            gl.useProgram(p);
            gl.uniform1i(uRef.current.u_bg, 0);
            bgTexRef.current = gl.createTexture();
            gl.activeTexture(gl.TEXTURE0);
            gl.bindTexture(gl.TEXTURE_2D, bgTexRef.current);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        }
        catch { }
    }, []);
    React.useEffect(() => {
        const gl = glRef.current;
        const tex = bgTexRef.current;
        if (!gl || !tex)
            return;
        gl.bindTexture(gl.TEXTURE_2D, tex);
        gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
        const fallback = makeFallbackBG(bgFallbackA, bgFallbackB, bgFallbackC);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, fallback);
        bgSizeRef.current = { w: fallback.width, h: fallback.height };
        if (backgroundImage) {
            // Reuse the image whose download was started during render. If the
            // prop changed since then, the ref points at a stale URL — start a
            // fresh one here.
            let img = bgImgRef.current;
            if (!img || img.src !== backgroundImage) {
                img = new Image();
                img.crossOrigin = 'anonymous';
                img.src = backgroundImage;
                bgImgRef.current = img;
            }
            const upload = () => {
                if (!glRef.current) {
                    setAssetsReady(true);
                    return;
                }
                gl.bindTexture(gl.TEXTURE_2D, tex);
                gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, img);
                bgSizeRef.current = { w: img.naturalWidth, h: img.naturalHeight };
                setAssetsReady(true);
            };
            if (img.complete && img.naturalWidth > 0) {
                upload();
            }
            else {
                img.onload = upload;
                img.onerror = () => { setAssetsReady(true); };
            }
        }
        else {
            setAssetsReady(true);
        }
    }, [backgroundImage, bgFallbackA, bgFallbackB, bgFallbackC]);
    React.useEffect(() => {
        const c = canvasRef.current, gl = glRef.current;
        if (!c || !gl)
            return;
        // Render at 0.7× — raymarch, fill-rate bound.
        const dpr = Math.min(size.dpr, 1.5) * 0.7;
        const w = Math.max(1, Math.floor(size.width * dpr)), h = Math.max(1, Math.floor(size.height * dpr));
        if (c.width !== w)
            c.width = w;
        if (c.height !== h)
            c.height = h;
        gl.viewport(0, 0, w, h);
    }, [size.width, size.height, size.dpr]);
    const eff = reducedMotion ? 0 : speed;
    useHeroAnimationFrame(props.rootRef, ({ elapsed }) => {
        const gl = glRef.current, p = programRef.current, c = canvasRef.current, tex = bgTexRef.current;
        if (!gl || !p || !c || !tex)
            return;
        gl.useProgram(p);
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, tex);
        const u = uRef.current;
        const ph = (h) => {
            const x = h.replace('#', '');
            const f = x.length === 3 ? x.split('').map(c => c + c).join('') : x;
            const n = parseInt(f, 16);
            return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
        };
        const [tR, tG, tB] = ph(tint);
        const [rR, rG, rB] = ph(rimColor);
        gl.uniform2f(u.u_resolution, c.width, c.height);
        gl.uniform2f(u.u_bgSize, bgSizeRef.current.w, bgSizeRef.current.h);
        gl.uniform1f(u.u_time, elapsed);
        gl.uniform2f(u.u_input, input.x, 1 - input.y);
        gl.uniform1f(u.u_inputActive, input.active ? 1 : 0);
        gl.uniform3f(u.u_tint, tR, tG, tB);
        gl.uniform3f(u.u_rim, rR, rG, rB);
        gl.uniform1f(u.u_refraction, refraction);
        gl.uniform1f(u.u_chromatic, chromatic);
        gl.uniform1f(u.u_fresnel, fresnel);
        gl.uniform1f(u.u_crystalSize, crystalSize);
        gl.uniform1f(u.u_speed, eff);
        gl.uniform2f(u.u_centerXY, centerX, centerY);
        gl.uniform1f(u.u_orbitRadius, orbitRadius);
        gl.uniform1f(u.u_orbitTilt, orbitTilt);
        gl.uniform1f(u.u_radiusJitter, radiusJitter);
        gl.uniform1f(u.u_bobAmount, bobAmount);
        gl.uniform1f(u.u_count, Math.max(1, Math.min(10, Math.floor(crystalCount))));
        gl.uniform1f(u.u_orbitSpeed, orbitSpeed);
        gl.uniform1f(u.u_spinSpeed, spinSpeed);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
    });
    return (_jsxs(_Fragment, { children: [_jsx("crazygl-stage", { style: { background: bgFallbackC }, children: _jsx("canvas", { ref: canvasRef, className: "crazygl-crystal-canvas", "aria-hidden": "true" }) }), _jsx("crazygl-content", { children: content.node })] }));
}
export default function CrystalRefraction(props) {
    return _jsx(CrazyGLWrapper, { hero: CrystalHero, metadata: metadata, ...props });
}
export { metadata };
