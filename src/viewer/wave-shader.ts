/**
 * The per-splat "materialization wave" used by the on-load reveal.
 *
 * The stock spark shaders render every splat at full color. To make the
 * scene *assemble* out of a haze — sparse white points that fill in color
 * and density as a wave rolls outward from the viewer — we need to touch
 * each splat's color *in the shader*, which the public API does not expose.
 * So we supply a custom vertex shader (SparkRenderer accepts `vertexShader` /
 * `extraUniforms`) that mirrors the stock shader's unpacking and projection,
 * then desaturates and fades the splat by a radial wave value.
 *
 * The wave is computed in *view space* (the same space the stock shader works
 * in), so it is anchored to the viewer: splats near the camera are revealed
 * first, and the band rolls outward as the radius grows.
 */

/**
 * Uniform block the reveal wave drives. All are updated per-frame by the
 * reveal controller; the shader reads them every draw.
 */
export const WAVE_UNIFORM_GLSL = `
uniform float uWaveRadius;
uniform float uWaveSoftness;
uniform float uWaveWhite;
`;

/**
 * The vertex shader. It is a copy of the stock splat vertex shader with a
 * wave modulation inserted right after the splat is unpacked: splats are
 * desaturated toward white and faded by the wave, so unrevealed splats read
 * as pale, sparse points and revealed ones as full color.
 */
export const WAVE_VERTEX_SHADER = /* glsl */ `precision highp float;
precision highp int;
precision highp usampler2DArray;

#include <splatDefines>

out vec4 vRgba;
out vec2 vSplatUv;
out vec3 vNdc;
flat out uint vSplatIndex;
flat out float adjustedStdDev;

uniform vec2 renderSize;
uniform vec4 renderToViewQuat;
uniform vec3 renderToViewPos;
uniform mat3 renderToViewBasis;
uniform float maxStdDev;
uniform float minPixelRadius;
uniform float maxPixelRadius;
uniform bool enableExtSplats;
uniform bool enableCovSplats;
uniform float time;
uniform float deltaTime;
uniform bool debugFlag;
uniform float minAlpha;
uniform bool enable2DGS;
uniform bool lodInflate;
uniform float blurAmount;
uniform float preBlurAmount;
uniform float focalDistance;
uniform float apertureAngle;
uniform float clipXY;
uniform float focalAdjustment;

${WAVE_UNIFORM_GLSL}

uniform usampler2D ordering;
uniform usampler2DArray extSplats;
uniform usampler2DArray extSplats2;

bool isPerspectiveMatrix( mat4 m ) {
    return m[ 2 ][ 3 ] == -1.0;
}

#include <logdepthbuf_pars_vertex>

void main() {

    gl_Position = vec4(0.0, 0.0, 2.0, 1.0);

    ivec2 orderingCoord = ivec2((gl_InstanceID >> 2) & 4095, gl_InstanceID >> 14);
    uint splatIndex = texelFetch(ordering, orderingCoord, 0)[gl_InstanceID & 3];
    if (splatIndex == 0xffffffffu) {

        return;
    }

    ivec3 texCoord = splatTexCoord(int(splatIndex));
    vec3 center, scales, xxyyzz, xyxzyz;
    vec4 quaternion, rgba;
    mat3 cov3D;
    bvec3 zeroScales = bvec3(false);

    if (enableExtSplats) {
        uvec4 ext1 = texelFetch(extSplats, texCoord, 0);
        float alpha = unpackSplatExtAlpha(ext1);
        if ((alpha == 0.0) || (alpha < minAlpha)) {
            return;
        }
        uvec4 ext2 = texelFetch(extSplats2, texCoord, 0);

        if (!enableCovSplats) {
            unpackSplatExt(ext1, ext2, center, scales, quaternion, rgba);
            zeroScales = equal(scales, vec3(0.0));
            if (all(zeroScales)) {
                return;
            }
        } else {
            unpackSplatExtCov(ext1, ext2, center, rgba, xxyyzz, xyxzyz);
            if (all(equal(xxyyzz, vec3(0.0))) && all(equal(xyxzyz, vec3(0.0)))) {
                return;
            }
        }
    } else {
        uvec4 packedData = texelFetch(extSplats, texCoord, 0);
        if (!enableCovSplats) {
            unpackSplatEncoding(packedData, center, scales, quaternion, rgba, vec4(0.0, 1.0, LN_SCALE_MIN, LN_SCALE_MAX));
            zeroScales = equal(scales, vec3(0.0));
            if (all(zeroScales)) {
                return;
            }
        } else {
            unpackSplatCovEncoding(packedData, center, rgba, xxyyzz, xyxzyz, vec4(0.0, 1.0, LN_SCALE_MIN, LN_SCALE_MAX));
            if (all(equal(xxyyzz, vec3(0.0))) && all(equal(xyxzyz, vec3(0.0)))) {
                return;
            }
        }

        rgba.a *= 2.0;
        if ((rgba.a == 0.0) || (rgba.a < minAlpha)) {
            return;
        }
    }

    rgba.rgb = max(rgba.rgb, vec3(0.0));

    adjustedStdDev = maxStdDev;
    if (rgba.a > 1.0) {

        rgba.a = min(rgba.a * 4.0 - 3.0, 5.0);

        if (lodInflate) {

            float opacity = exp((rgba.a * rgba.a - 1.0) / 2.718281828459045);
            float rescale = pow(opacity, 1.0 / 3.0);
            scales *= rescale;
            rgba.a = 1.0;
        }

        adjustedStdDev = maxStdDev + 0.7 * (rgba.a - 1.0);
    }

    vec3 viewCenter = (!enableCovSplats ? quatVec(renderToViewQuat, center) : (renderToViewBasis * center)) + renderToViewPos;

    if (viewCenter.z >= 0.0) {
        return;
    }

    vec4 clipCenter = projectionMatrix * vec4(viewCenter, 1.0);

    if (abs(clipCenter.z) >= clipCenter.w) {
        return;
    }

    float clip = clipXY * clipCenter.w;
    if (abs(clipCenter.x) > clip || abs(clipCenter.y) > clip) {
        return;
    }

    // ---- the reveal wave -------------------------------------------------
    // viewCenter is in view space, so the camera sits at the origin and looks
    // down -Z. A splat's distance from the viewer is |viewCenter|. A
    // smoothstep band of configurable softness reveals splats as the band's
    // radius sweeps past them: inside the band (dist < radius - softness) the
    // splat is fully revealed; beyond it, hidden.
    float dist = length(viewCenter);
    float reveal = 1.0 - smoothstep(uWaveRadius - uWaveSoftness, uWaveRadius, dist);

    // Desaturate toward white and fade alpha with the wave, so unrevealed
    // splats read as pale, sparse points rather than full color.
    float lum = dot(rgba.rgb, vec3(0.2126, 0.7152, 0.0722));
    vec3 pale = mix(rgba.rgb, vec3(lum), uWaveWhite);
    rgba.rgb = mix(pale, rgba.rgb, reveal);
    rgba.a *= reveal;
    // ------------------------------------------------------------------------

    if (rgba.a < minAlpha) {
        return;
    }
    vRgba = rgba;
    vSplatUv = position.xy * adjustedStdDev;

    vSplatIndex = splatIndex;

    if (!enableCovSplats) {

        vec4 viewQuaternion = quatQuat(renderToViewQuat, quaternion);

        if (enable2DGS && any(zeroScales)) {

            vec3 offset;

            if (zeroScales.z) {
                offset = vec3(vSplatUv.xy * scales.xy, 0.0);
            } else if (zeroScales.y) {
                offset = vec3(vSplatUv.x, 0.0, vSplatUv.y * scales.z);
            } else {
                offset = vec3(0.0, vSplatUv.xy * scales.yz);
            }

            vec3 viewPos = viewCenter + quatVec(viewQuaternion, offset);
            gl_Position = projectionMatrix * vec4(viewPos, 1.0);
            vNdc = gl_Position.xyz / gl_Position.w;

            #include <logdepthbuf_vertex>
            return;
        }

        mat3 RS = scaleQuaternionToMatrix(scales, viewQuaternion);
        cov3D = RS * transpose(RS);
    } else {
        cov3D = mat3(
            xxyyzz.x, xyxzyz.x, xyxzyz.y,
            xyxzyz.x, xxyyzz.y, xyxzyz.z,
            xyxzyz.y, xyxzyz.z, xxyyzz.z
        );
        cov3D = renderToViewBasis * cov3D * transpose(renderToViewBasis);
    }

    vec2 scaledRenderSize = renderSize * focalAdjustment;
    vec2 focal = 0.5 * scaledRenderSize * vec2(projectionMatrix[0][0], projectionMatrix[1][1]);

    mat3 J;
    if (isOrthographic) {
        J = mat3(
            focal.x, 0.0, 0.0,
            0.0, focal.y, 0.0,
            0.0, 0.0, 0.0
        );
    } else {
        float invZ = 1.0 / viewCenter.z;
        vec2 J1 = focal * invZ;
        vec2 J2 = -(J1 * viewCenter.xy) * invZ;
        J = mat3(
            J1.x, 0.0, J2.x,
            0.0, J1.y, J2.y,
            0.0, 0.0, 1.0
        );
    }

    mat3 cov2D = transpose(J) * cov3D * J;
    float a = cov2D[0][0];
    float d = cov2D[1][1];
    float b = cov2D[0][1];

    a += preBlurAmount;
    d += preBlurAmount;

    float fullBlurAmount = blurAmount;
    if ((focalDistance > 0.0) && (apertureAngle > 0.0)) {
        float focusRadius = maxPixelRadius;
        if (viewCenter.z < 0.0) {
            float focusBlur = abs((-viewCenter.z - focalDistance) / viewCenter.z);
            float apertureRadius = focal.x * tan(0.5 * apertureAngle);
            focusRadius = focusBlur * apertureRadius;
        }
        fullBlurAmount = clamp(sqr(focusRadius), blurAmount, sqr(maxPixelRadius));
    }

    float detOrig = a * d - b * b;
    a += fullBlurAmount;
    d += fullBlurAmount;
    float det = a * d - b * b;

    float blurAdjust = sqrt(max(0.0, detOrig / det));
    rgba.a *= blurAdjust;
    if (rgba.a < minAlpha) {
        return;
    }
    vRgba.a = rgba.a;

    float eigenAvg = 0.5 * (a + d);
    float halfDiagDiff = 0.5 * (a - d);
    float eigenDelta = sqrt(sqr(halfDiagDiff) + sqr(b));
    float eigen1 = eigenAvg + eigenDelta;
    float eigen2 = max(0.0, det / eigen1);

    vec2 eigenVec1Unnorm = (halfDiagDiff >= 0.0)
        ? vec2(eigenDelta + halfDiagDiff, b)
        : vec2(b, eigenDelta - halfDiagDiff);
    float eigenVec1Len2 = dot(eigenVec1Unnorm, eigenVec1Unnorm);
    vec2 eigenVec1 = (eigenVec1Len2 > 0.0) ? eigenVec1Unnorm * inversesqrt(eigenVec1Len2) : vec2(1.0, 0.0);
    vec2 eigenVec2 = vec2(eigenVec1.y, -eigenVec1.x);

    float scale1 = min(maxPixelRadius, adjustedStdDev * sqrt(eigen1));
    float scale2 = min(maxPixelRadius, adjustedStdDev * sqrt(eigen2));
    if (scale1 < minPixelRadius && scale2 < minPixelRadius) {
        return;
    }

    vec2 pixelOffset = position.x * eigenVec1 * scale1 + position.y * eigenVec2 * scale2;
    vec2 ndcOffset = (2.0 / scaledRenderSize) * pixelOffset;

    vec3 ndcCenter = clipCenter.xyz / clipCenter.w;
    vec3 ndc = vec3(ndcCenter.xy + ndcOffset, ndcCenter.z);

    vNdc = ndc;
    gl_Position = vec4(ndc.xy * clipCenter.w, clipCenter.zw);

    #include <logdepthbuf_vertex>
}
`;