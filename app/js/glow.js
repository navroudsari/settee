// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Nav Roudsari. See LICENSE and NOTICE.
/*
 * Lamplight (ES5): the slow light on the wall behind radio. Dithered: 8-bit TV panels show smooth,
 * dim gradients as bands.
 * Plain WebGL, no library: the scene is one light on a flat wall.
 */
(function () {
    'use strict';

    var VERT = 'attribute vec2 p;void main(){gl_Position=vec4(p,0.,1.);}';
    var FRAG = 'precision mediump float;uniform vec2 size;uniform float t;uniform vec3 wall;uniform vec3 lamp;' +
        // Dither: an even, patternless spread of values from two irrational steps (no copied noise function).
        'float grain(vec2 q){return fract(q.x*.754878+q.y*.569840);}' +
        'void main(){vec2 uv=gl_FragCoord.xy/size;float k=size.x/size.y;' +
        'vec2 c=vec2(.83+.02*sin(t*.11),.34+.03*sin(t*.07));' +
        'vec2 d=(uv-c)*vec2(k,1.);float r=length(d);' +
        'float glow=exp(-r*r*3.2)*(.42+.03*sin(t*.31));' +
        'float up=exp(-d.x*d.x*9.)*smoothstep(-.05,.75,d.y)*(1.-smoothstep(.35,1.,d.y))*.05;' +
        'vec3 col=wall*(.80+.20*uv.y)+lamp*(glow+up)*.72;'   /* light adds: no khaki where warm meets teal */ +
        'col+=(fract(grain(gl_FragCoord.xy)+t*.618034)-.5)/160.;' +
        'gl_FragColor=vec4(col,1.);}';

    // Runs until stop(). Falls back to nothing (the plain wall behind it) without WebGL, holds
    // still if the TV can't keep up or motion is to be reduced, and gives its GPU memory back.
    function wall(host, wallRgb, lampRgb) {
        var cv = document.createElement('canvas'), gl = null, raf = 0, dead = false;
        cv.width = 960; cv.height = 540;
        cv.className = 'glow-wall';
        var opt = { alpha: false, antialias: false, depth: false, stencil: false, powerPreference: 'low-power' };
        try { gl = cv.getContext('webgl', opt); } catch (e) { }
        if (!gl) { return null; }
        function shader(type, src) {
            var s = gl.createShader(type);
            gl.shaderSource(s, src);
            gl.compileShader(s);
            return s;
        }
        var prog = gl.createProgram(), vs = shader(gl.VERTEX_SHADER, VERT), fs = shader(gl.FRAGMENT_SHADER, FRAG), buf = gl.createBuffer();
        gl.attachShader(prog, vs); gl.attachShader(prog, fs); gl.linkProgram(prog);
        function free() {
            if (dead) { return; }
            dead = true;
            cancelAnimationFrame(raf);
            gl.deleteBuffer(buf); gl.deleteShader(vs); gl.deleteShader(fs); gl.deleteProgram(prog);
            var ext = gl.getExtension('WEBGL_lose_context');
            if (ext) { ext.loseContext(); }
            if (cv.parentNode) { cv.parentNode.removeChild(cv); }
        }
        if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) { free(); return null; }
        gl.useProgram(prog);
        gl.bindBuffer(gl.ARRAY_BUFFER, buf);
        gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
        var at = gl.getAttribLocation(prog, 'p');
        gl.enableVertexAttribArray(at);
        gl.vertexAttribPointer(at, 2, gl.FLOAT, false, 0, 0);
        gl.uniform2f(gl.getUniformLocation(prog, 'size'), cv.width, cv.height);
        gl.uniform3f(gl.getUniformLocation(prog, 'wall'), wallRgb[0] / 255, wallRgb[1] / 255, wallRgb[2] / 255);
        gl.uniform3f(gl.getUniformLocation(prog, 'lamp'), lampRgb[0] / 255, lampRgb[1] / 255, lampRgb[2] / 255);
        var uT = gl.getUniformLocation(prog, 't');
        function draw(ms) { gl.uniform1f(uT, (ms / 1000) % 3600); gl.drawArrays(gl.TRIANGLES, 0, 3); }
        host.insertBefore(cv, host.firstChild);
        draw(0);
        var still = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
        var last = 0, prev = 0, slow = 0;
        function frame(now) {
            if (dead) { return; }
            if (prev && now - prev > 50 && now - prev < 1000) { slow++; } else if (slow) { slow -= 0.25; }
            prev = now;
            if (slow > 20) { return; }                      // can't keep up: the light holds still
            if (now - last >= 48) { last = now; draw(now); }   // about 20 a second is plenty for a slow light
            raf = requestAnimationFrame(frame);
        }
        if (!still) { raf = requestAnimationFrame(frame); }
        return { stop: free };
    }

    window.SetteeGlow = { wall: wall };
})();
