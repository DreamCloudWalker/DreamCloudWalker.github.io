precision mediump float;
uniform sampler2D uTexSampler;
uniform float uGamma;
uniform int uMode; // 0: original, 1: gamma encode (brighten), 2: gamma decode (darken)
varying lowp vec2 vTexCoord;

void main() {
    vec4 color = texture2D(uTexSampler, vTexCoord);
    vec3 result = color.rgb;

    if (uMode == 1) {
        // Gamma编码: linear -> sRGB (变亮)
        result = pow(color.rgb, vec3(1.0 / uGamma));
    } else if (uMode == 2) {
        // Gamma解码: sRGB -> linear (变暗)
        result = pow(color.rgb, vec3(uGamma));
    }

    gl_FragColor = vec4(result, color.a);
}
