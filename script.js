const video = document.getElementById('video');
    const bgC = document.getElementById('bgC');
    const drawC = document.getElementById('drawC');
    const portalC = document.getElementById('portalC');
    const handC = document.getElementById('handC');
    const bx = bgC.getContext('2d');
    const dx = drawC.getContext('2d');
    const px = portalC.getContext('2d');
    const hx = handC.getContext('2d');

    let W = 640, H = 360, stream = null, mpCam = null, hModel = null, raf = null, t = 0;

    // ── Magic Audio Engine ──────────────────────────────────────────
    class MagicAudio {
        constructor() {
            this.ctx = null;
            this.portalOsc = null;
            this.portalGain = null;
            this.sparkGain = null;
            this.initialized = false;
        }
        init() {
            if (this.initialized) return;
            this.ctx = new (window.AudioContext || window.webkitAudioContext)();
            
            // Portal Hum
            this.portalGain = this.ctx.createGain();
            this.portalGain.gain.value = 0;
            this.portalGain.connect(this.ctx.destination);
            
            this.portalOsc = this.ctx.createOscillator();
            this.portalOsc.type = 'sawtooth';
            this.portalOsc.frequency.value = 55; // Low A
            
            const filter = this.ctx.createBiquadFilter();
            filter.type = 'lowpass';
            filter.frequency.value = 400;
            
            this.portalOsc.connect(filter);
            filter.connect(this.portalGain);
            this.portalOsc.start();

            // Spark Sound (Noise)
            this.sparkGain = this.ctx.createGain();
            this.sparkGain.gain.value = 0;
            this.sparkGain.connect(this.ctx.destination);
            
            this.initialized = true;
        }
        setPortalVolume(v) {
            if (!this.initialized) return;
            this.portalGain.gain.setTargetAtTime(v * 0.15, this.ctx.currentTime, 0.1);
            this.portalOsc.frequency.setTargetAtTime(55 + v * 20, this.ctx.currentTime, 0.1);
        }
        playSpark() {
            if (!this.initialized) return;
            const b = this.ctx.createBuffer(1, this.ctx.sampleRate * 0.05, this.ctx.sampleRate);
            const d = b.getChannelData(0);
            for (let i = 0; i < d.length; i++) d[i] = Math.random() * 2 - 1;
            const s = this.ctx.createBufferSource();
            s.buffer = b;
            const g = this.ctx.createGain();
            const f = this.ctx.createBiquadFilter();
            f.type = 'highpass'; f.frequency.value = 3000;
            g.gain.setValueAtTime(0.05, this.ctx.currentTime);
            g.gain.exponentialRampToValueAtTime(0.001, this.ctx.currentTime + 0.05);
            s.connect(f); f.connect(g); g.connect(this.ctx.destination);
            s.start();
        }
        woosh(up = true) {
            if (!this.initialized) return;
            const o = this.ctx.createOscillator();
            const g = this.ctx.createGain();
            o.type = 'sine';
            const startF = up ? 100 : 800;
            const endF = up ? 800 : 100;
            o.frequency.setValueAtTime(startF, this.ctx.currentTime);
            o.frequency.exponentialRampToValueAtTime(endF, this.ctx.currentTime + 0.3);
            g.gain.setValueAtTime(0, this.ctx.currentTime);
            g.gain.linearRampToValueAtTime(0.1, this.ctx.currentTime + 0.05);
            g.gain.linearRampToValueAtTime(0, this.ctx.currentTime + 0.3);
            o.connect(g); g.connect(this.ctx.destination);
            o.start(); o.stop(this.ctx.currentTime + 0.3);
        }
    }
    const audio = new MagicAudio();

    // ── Kalman filter (1D) ──────────────────────────────────────────
    class Kalman1D {
        constructor(R = 0.01, Q = 3) { this.R = R; this.Q = Q; this.x = null; this.P = 1; }
        update(z) {
            if (this.x === null) { this.x = z; return z; }
            this.P += this.Q;
            const K = this.P / (this.P + this.R);
            this.x += K * (z - this.x);
            this.P *= (1 - K);
            return this.x;
        }
    }

    // Per-hand tracking
    function makeHand(cid, gid) {
        return {
            kx: new Kalman1D(), ky: new Kalman1D(),  // Kalman for raw
            ex: null, ey: null,                        // exponential smooth output
            lx: null, ly: null,                        // last drawn point
            pts: [],                                 // recent points for bezier
            particles: [],                           // hand aura dots
            lastLandmarks: null,                      // for loop rendering
            history: [],                             // landmark history for trails
            cid, gid,
            gesture: '', prevGesture: '', gestureCount: 0// debounce gesture
        };
    }
    const hands = [makeHand('color1', 'g1'), makeHand('color2', 'g2')];

    // ── Portal state ────────────────────────────────────────────────
    function makePortal(colorHex, color2Hex) {
        return {
            on: false, closing: false,
            x: 0, y: 0, tx: 0, ty: 0,       // current & target position
            r: 0, targetR: 0,
            angle: 0, opacity: 0,
            sparks: [], trail: [],
            colorHex, color2Hex,
            // crack lines (static per summon)
            cracks: []
        };
    }
    const portals = [
        makePortal('#818cf8', '#38bdf8'),
        makePortal('#f43f5e', '#fb923c')
    ];

    // ── Helpers ─────────────────────────────────────────────────────
    const lerp = (a, b, t) => a + (b - a) * t;
    const dist = (x1, y1, x2, y2) => Math.sqrt((x2 - x1) ** 2 + (y2 - y1) ** 2);
    const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

    function setStatus(t, d) { document.getElementById('stxt').textContent = t; document.getElementById('dot').style.background = d; }
    function setG(i, txt, c) { const e = document.getElementById(hands[i].gid); e.textContent = txt; e.style.color = c || 'var(--color-text-secondary)'; }

    function resize() {
        const c = drawC.parentElement;
        W = c.clientWidth; H = c.clientHeight;
        [bgC, drawC, portalC, handC].forEach(cv => { cv.width = W; cv.height = H; });
        drawBg();
    }

    function drawBg() {
        bx.clearRect(0, 0, W, H);
        
        // Cosmic Nebula
        const g = bx.createRadialGradient(W/2, H/2, 0, W/2, H/2, W);
        g.addColorStop(0, '#060612');
        g.addColorStop(0.5, '#0a0a20');
        g.addColorStop(1, '#000');
        bx.fillStyle = g;
        bx.fillRect(0, 0, W, H);

        // Nebula clouds
        bx.globalCompositeOperation = 'screen';
        for(let i=0; i<3; i++) {
            const x = Math.random() * W;
            const y = Math.random() * H;
            const r = 200 + Math.random() * 300;
            const cg = bx.createRadialGradient(x, y, 0, x, y, r);
            const col = i === 0 ? '#1e1b4b' : i === 1 ? '#312e81' : '#1e3a8a';
            cg.addColorStop(0, col + '33');
            cg.addColorStop(1, 'transparent');
            bx.fillStyle = cg;
            bx.beginPath(); bx.arc(x, y, r, 0, Math.PI * 2); bx.fill();
        }
        bx.globalCompositeOperation = 'source-over';

        // subtle grid
        bx.strokeStyle = 'rgba(255,255,255,0.03)';
        bx.lineWidth = 1;
        for (let x = 0; x < W; x += 60) { bx.beginPath(); bx.moveTo(x, 0); bx.lineTo(x, H); bx.stroke(); }
        for (let y = 0; y < H; y += 60) { bx.beginPath(); bx.moveTo(0, y); bx.lineTo(W, y); bx.stroke(); }
        
        // Twinkling stars
        for (let i = 0; i < 120; i++) {
            bx.beginPath();
            const r = Math.random() * 1.2;
            bx.arc(Math.random() * W, Math.random() * H, r, 0, Math.PI * 2);
            bx.fillStyle = `rgba(255,255,255,${Math.random() * 0.4 + 0.1})`;
            bx.fill();
            if (Math.random() > 0.95) { // Star glow
                bx.shadowBlur = 10; bx.shadowColor = '#fff';
                bx.fill(); bx.shadowBlur = 0;
            }
        }
    }

    // ── Gesture detection (debounced) ───────────────────────────────
    function getFingers(lm) {
        return [lm[8].y < lm[6].y, lm[12].y < lm[10].y, lm[16].y < lm[14].y, lm[20].y < lm[18].y];
    }
    function classifyGesture(f) {
        const [i, m, r, p] = f;
        if (!i && !m && !r && !p) return 'fist';
        if (i && m && r && p) return 'palm';
        if (i && !m) return 'draw';
        if (i && m && !r && !p) return 'pause';
        return 'none';
    }
    function debouncedGesture(hi, raw, thresh = 3) {
        const h = hands[hi];
        if (raw === h.prevGesture) {
            h.gestureCount++;
            if (h.gestureCount >= thresh) h.gesture = raw;
        } else {
            h.prevGesture = raw;
            h.gestureCount = 0;
        }
        return h.gesture;
    }

    // ── Smooth XY: Kalman → exponential ────────────────────────────
    function smoothXY(hi, rawX, rawY) {
        const h = hands[hi];
        const kx = h.kx.update(rawX);
        const ky = h.ky.update(rawY);
        const ALPHA = 0.85; // Faster tracking (less lag)
        if (h.ex === null) { h.ex = kx; h.ey = ky; }
        h.ex = lerp(h.ex, kx, ALPHA);
        h.ey = lerp(h.ey, ky, ALPHA);
        return { x: h.ex, y: h.ey };
    }

    // ── Drawing with catmull-rom spline ────────────────────────────
    function addPoint(hi, x, y) {
        const h = hands[hi];
        h.pts.push({ x, y });
        if (h.pts.length > 6) h.pts.shift();
    }

    function drawCatmullSegment(p0, p1, p2, p3, col, lw) {
        dx.beginPath();
        dx.moveTo(p1.x, p1.y);
        const steps = 16;
        for (let k = 1; k <= steps; k++) {
            const tt = k / steps, tt2 = tt * tt, tt3 = tt2 * tt;
            const x = 0.5 * ((2 * p1.x) + (-p0.x + p2.x) * tt + (2 * p0.x - 5 * p1.x + 4 * p2.x - p3.x) * tt2 + (-p0.x + 3 * p1.x - 3 * p2.x + p3.x) * tt3);
            const y = 0.5 * ((2 * p1.y) + (-p0.y + p2.y) * tt + (2 * p0.y - 5 * p1.y + 4 * p2.y - p3.y) * tt2 + (-p0.y + 3 * p1.y - 3 * p2.y + p3.y) * tt3);
            dx.lineTo(x, y);
        }
        dx.strokeStyle = col;
        dx.lineWidth = lw;
        dx.lineCap = 'round';
        dx.lineJoin = 'round';
        dx.stroke();
    }

    function strokeDraw(hi, x, y) {
        const h = hands[hi];
        const col = document.getElementById(h.cid).value;
        const base = parseInt(document.getElementById('sizeRange').value);
        addPoint(hi, x, y);
        if (h.pts.length >= 4) {
            const n = h.pts.length;
            const p0 = h.pts[n - 4], p1 = h.pts[n - 3], p2 = h.pts[n - 2], p3 = h.pts[n - 1];
            const spd = clamp(dist(p1.x, p1.y, p2.x, p2.y), 0, 40);
            const lw = Math.max(1, base * (1 - spd / 60) + base * 0.4);
            drawCatmullSegment(p0, p1, p2, p3, col, lw);
            
            // Audio & visual sparks
            if (t % 2 === 0) audio.playSpark();
            for(let i=0; i<3; i++) {
                h.particles.push(new AuraParticle(x + (Math.random()-0.5)*10, y + (Math.random()-0.5)*10, col));
            }
        }
    }

    // ── Portal rendering ────────────────────────────────────────────
    function genCracks(r, n) {
        const arr = [];
        for (let i = 0; i < n; i++) {
            const a = Math.random() * Math.PI * 2;
            const len = r * (0.4 + Math.random() * 0.6);
            const segs = 4;
            const pts = [{ x: Math.cos(a) * r, y: Math.sin(a) * r }];
            let cx2 = pts[0].x, cy2 = pts[0].y;
            for (let s = 0; s < segs; s++) {
                const da = a + (Math.random() - 0.5) * 0.8;
                const dl = len / segs;
                cx2 += Math.cos(da) * dl;
                cy2 += Math.sin(da) * dl;
                pts.push({ x: cx2, y: cy2 });
            }
            arr.push(pts);
        }
        return arr;
    }

    function makeSpark(cx, cy, r) {
        const a = Math.random() * Math.PI * 2;
        const spd = Math.random() * 4 + 1.5;
        return {
            x: cx + Math.cos(a) * r * 0.8, y: cy + Math.sin(a) * r * 0.8,
            vx: Math.cos(a) * spd, vy: Math.sin(a) * spd,
            life: 1, decay: Math.random() * 0.025 + 0.012, size: Math.random() * 3 + 1
        };
    }

    class AuraParticle {
        constructor(x, y, color) {
            this.x = x; this.y = y;
            // Velocity based on a small explosion from center
            this.vx = (Math.random() - 0.5) * 1.5;
            this.vy = (Math.random() - 0.5) * 1.5;
            this.life = 1.0;
            this.decay = Math.random() * 0.03 + 0.015;
            this.size = Math.random() * 5 + 3;
            this.color = color;
            // Add some color variance (slight hue shift)
            this.hueShift = (Math.random() - 0.5) * 20;
        }
        update() {
            this.x += this.vx;
            this.y += this.vy;
            this.life -= this.decay;
        }
    }

    class Ember {
        constructor() {
            this.reset();
        }
        reset() {
            this.x = Math.random() * W;
            this.y = H + 20;
            this.vx = (Math.random() - 0.5) * 1.5;
            this.vy = -(Math.random() * 1.2 + 0.5);
            this.life = 1.0;
            this.decay = Math.random() * 0.01 + 0.005;
            this.size = Math.random() * 2 + 1;
        }
        update() {
            this.x += this.vx;
            this.y += this.vy;
            this.life -= this.decay;
            if (this.life <= 0) this.reset();
        }
        draw(ctx) {
            ctx.save();
            ctx.globalAlpha = this.life * 0.6;
            ctx.beginPath();
            ctx.arc(this.x, this.y, this.size, 0, Math.PI * 2);
            ctx.fillStyle = '#fbbf24';
            ctx.shadowBlur = 5;
            ctx.shadowColor = '#fbbf24';
            ctx.fill();
            ctx.restore();
        }
    }
    const embers = Array.from({ length: 40 }, () => new Ember());

    function drawMandala(hx, cx, cy, r, t, col) {
        hx.save();
        hx.translate(cx, cy);
        
        // Background glow
        const g = hx.createRadialGradient(0, 0, 0, 0, 0, r * 1.2);
        g.addColorStop(0, col + '44');
        g.addColorStop(1, 'transparent');
        hx.fillStyle = g;
        hx.beginPath(); hx.arc(0, 0, r * 1.2, 0, Math.PI * 2); hx.fill();

        hx.shadowBlur = 20;
        hx.shadowColor = col;
        hx.strokeStyle = col;
        hx.lineWidth = 2;

        const layers = 5;
        for (let l = 0; l < layers; l++) {
            hx.save();
            const rot = t * (0.01 + l * 0.005) * (l % 2 === 0 ? 1 : -1);
            hx.rotate(rot);
            const lr = r * (0.3 + (l / layers) * 0.7);
            
            // Pulse effect
            const pulse = 1 + Math.sin(t * 0.05 + l) * 0.05;
            hx.scale(pulse, pulse);

            // Circle
            hx.beginPath();
            hx.arc(0, 0, lr, 0, Math.PI * 2);
            hx.stroke();

            // Intricate Geometry
            const sides = l === 0 ? 4 : l === 1 ? 8 : l === 2 ? 12 : 16;
            hx.beginPath();
            for (let s = 0; s < sides; s++) {
                const a = (s / sides) * Math.PI * 2;
                const x = Math.cos(a) * lr;
                const y = Math.sin(a) * lr;
                if (s === 0) hx.moveTo(x, y); else hx.lineTo(x, y);
                
                // Mystic Runes / Spokes
                hx.moveTo(x, y);
                hx.lineTo(x * 1.15, y * 1.15);
            }
            hx.closePath();
            hx.stroke();

            // Rotating runes (dots)
            for (let s = 0; s < sides; s++) {
                const a = (s / sides) * Math.PI * 2 + t * 0.02;
                hx.beginPath();
                hx.arc(Math.cos(a) * lr * 0.85, Math.sin(a) * lr * 0.85, 2, 0, Math.PI * 2);
                hx.fillStyle = '#fff'; hx.fill();
            }
            hx.restore();
        }
        hx.restore();
    }

    function summon(idx, wx, wy) {
        const p = portals[idx];
        if (!p.on) {
            audio.woosh(true);
            p.on = true; p.closing = false;
            p.tx = wx; p.ty = wy;
            p.x = wx; p.y = wy;
            p.targetR = Math.min(W, H) * 0.22;
            p.cracks = genCracks(p.targetR, 12);
        } else {
            p.tx = wx; p.ty = wy;
        }
    }

    function closePortal(idx) {
        if (portals[idx].on && !portals[idx].closing) {
            audio.woosh(false);
            portals[idx].closing = true;
        }
    }

    function renderPortal(idx) {
        const p = portals[idx];
        if (!p.on && p.r < 1) return;

        // smooth position (near-instant for parallel movement)
        const oldX = p.x, oldY = p.y;
        p.x = lerp(p.x, p.tx, 0.85);
        p.y = lerp(p.y, p.ty, 0.85);
        const mdx = p.x - oldX, mdy = p.y - oldY;
        const cx = p.x, cy = p.y;

        if (!p.closing) {
            p.r = lerp(p.r, p.targetR, 0.06);
            p.opacity = lerp(p.opacity, 1, 0.07);
        } else {
            p.r = lerp(p.r, 0, 0.09);
            p.opacity = lerp(p.opacity, 0, 0.07);
            if (p.r < 1.5) { p.on = false; p.r = 0; p.opacity = 0; p.sparks = []; return; }
        }
        p.angle += 0.025;
        const r = p.r;
        const col = p.colorHex, col2 = p.color2Hex;
        const op = clamp(p.opacity, 0, 1);

        px.save();
        px.globalAlpha = op;

        // ── Black hole ──────────────────────────────────────────
        const hole = px.createRadialGradient(cx, cy, 0, cx, cy, r);
        hole.addColorStop(0, 'rgba(0,0,0,1)');
        hole.addColorStop(0.65, 'rgba(0,0,0,0.95)');
        hole.addColorStop(0.85, 'rgba(0,0,0,0.6)');
        hole.addColorStop(1, 'rgba(0,0,0,0)');
        px.beginPath();
        px.ellipse(cx, cy, r, r * 1.22, p.angle * 0.1, 0, Math.PI * 2);
        px.fillStyle = hole;
        px.fill();

        // ── Swirl rings ─────────────────────────────────────────
        for (let s = 0; s < 8; s++) {
            const frac = s / 8;
            const sr = r * (0.55 + frac * 0.55);
            const rot = p.angle * (s % 2 === 0 ? 1.4 : -1.4) + frac * Math.PI * 2;
            const arcLen = Math.PI * (0.5 + frac * 1.1);
            const grd = px.createLinearGradient(cx - sr, cy, cx + sr, cy);
            grd.addColorStop(0, col + '00');
            grd.addColorStop(0.5, s % 2 === 0 ? col : col2);
            grd.addColorStop(1, col + '00');
            px.beginPath();
            px.ellipse(cx, cy, sr, sr * 1.22, rot, 0, arcLen);
            px.strokeStyle = grd;
            px.lineWidth = 1.8;
            px.globalAlpha = op * (0.35 + frac * 0.55);
            px.stroke();
        }
        px.globalAlpha = op;

        // ── Main glowing rim ─────────────────────────────────────
        for (let pass = 0; pass < 3; pass++) {
            const rr = r * (1.0 + pass * 0.07);
            const rimG = px.createRadialGradient(cx, cy, rr * 0.88, cx, cy, rr * 1.18);
            rimG.addColorStop(0, col + (pass === 0 ? 'ff' : '88'));
            rimG.addColorStop(0.5, col2 + (pass === 0 ? 'cc' : '44'));
            rimG.addColorStop(1, col + '00');
            px.beginPath();
            px.ellipse(cx, cy, rr, rr * 1.22, p.angle * (0.2 + pass * 0.1), 0, Math.PI * 2);
            px.strokeStyle = rimG;
            px.lineWidth = pass === 0 ? 5 : 2.5;
            px.globalAlpha = op * (1 - pass * 0.25);
            px.stroke();
        }
        px.globalAlpha = op;

        // ── Outer glow ───────────────────────────────────────────
        const og = px.createRadialGradient(cx, cy, r, cx, cy, r * 1.7);
        og.addColorStop(0, col + '55');
        og.addColorStop(1, col + '00');
        px.beginPath();
        px.ellipse(cx, cy, r * 1.6, r * 1.95, 0, 0, Math.PI * 2);
        px.fillStyle = og;
        px.fill();

        // ── Orbiting sparks ──────────────────────────────────────
        const n = 14;
        for (let k = 0; k < n; k++) {
            const a = p.angle * 2.2 + k * (Math.PI * 2 / n);
            const rr = r * (0.92 + Math.sin(p.angle * 4 + k * 0.7) * 0.08);
            const sx = cx + Math.cos(a) * rr;
            const sy = cy + Math.sin(a) * rr * 1.22;
            const sz = 2 + Math.sin(p.angle * 3 + k) * 1;
            px.beginPath();
            px.arc(sx, sy, sz, 0, Math.PI * 2);
            px.fillStyle = k % 3 === 0 ? '#fbbf24' : k % 3 === 1 ? col : '#fff';
            px.globalAlpha = op * (0.6 + Math.sin(p.angle * 5 + k) * 0.4);
            px.fill();
        }
        px.globalAlpha = op;

        // ── Wall cracks (locked to center) ──────────────────────
        if (!p.closing) {
            p.cracks.forEach(pts => {
                px.beginPath();
                px.moveTo(cx + pts[0].x, cy + pts[0].y);
                for (let i = 1; i < pts.length; i++)
                    px.lineTo(cx + pts[i].x, cy + pts[i].y);
                px.strokeStyle = col;
                px.lineWidth = 1.2;
                px.globalAlpha = op * 0.55;
                px.stroke();
            });
        }
        px.globalAlpha = op;

        // ── Flying sparks (updated by movement delta) ──────────
        if (!p.closing && p.sparks.length < 50 && Math.random() < 0.5)
            p.sparks.push(makeSpark(cx, cy, r));
        p.sparks = p.sparks.filter(sp => {
            sp.x += sp.vx + mdx; sp.y += sp.vy + mdy; // Apply portal movement to sparks
            sp.vx *= 0.96; sp.vy *= 0.96;
            sp.life -= sp.decay;
            if (sp.life <= 0) return false;
            px.beginPath();
            px.arc(sp.x, sp.y, sp.size * sp.life, 0, Math.PI * 2);
            px.fillStyle = '#fbbf24';
            px.globalAlpha = op * sp.life * 0.85;
            px.fill();
            return true;
        });

        px.globalAlpha = 1;
        px.restore();
    }

    function drawGlowHand(hx, lm, col) {
        // HAND_CONNECTIONS is [ [a, b], ... ]
        const baseSize = 4.5;

        // ── Energy Ribbons (Connectors) ──────────────────────────
        hx.save();
        hx.shadowBlur = 12;
        hx.shadowColor = col;
        HAND_CONNECTIONS.forEach(([a, b]) => {
            const p1 = { x: (1 - lm[a].x) * W, y: lm[a].y * H };
            const p2 = { x: (1 - lm[b].x) * W, y: lm[b].y * H };

            const grad = hx.createLinearGradient(p1.x, p1.y, p2.x, p2.y);
            grad.addColorStop(0, col + 'aa');
            grad.addColorStop(0.5, '#fff');
            grad.addColorStop(1, col + 'aa');

            hx.beginPath();
            hx.moveTo(p1.x, p1.y);
            hx.lineTo(p2.x, p2.y);
            hx.strokeStyle = grad;
            hx.lineWidth = 1.8;
            hx.lineCap = 'round';
            hx.stroke();

            // Glow line
            hx.globalAlpha = 0.2;
            hx.lineWidth = 6;
            hx.stroke();
            hx.globalAlpha = 1.0;
        });

        // ── Glowing Joints (Landmarks) ───────────────────────────
        lm.forEach((pt, i) => {
            const x = (1 - pt.x) * W, y = pt.y * H;
            const isTip = (i === 4 || i === 8 || i === 12 || i === 16 || i === 20);
            const size = isTip ? baseSize * 1.5 : baseSize;

            // Speed flare for tips
            if (isTip && hands.some(h => h.history.length > 1)) {
                const h = hands.find(h => h.lastLandmarks === lm);
                if (h && h.history.length > 1) {
                    const prev = h.history[h.history.length - 2][i];
                    const spd = dist(x, y, (1 - prev.x) * W, prev.y * H);
                    if (spd > 5) {
                        hx.save();
                        hx.globalAlpha = Math.min(0.5, spd / 50);
                        const flareSize = spd * 1.5;
                        const fGrad = hx.createRadialGradient(x, y, 0, x, y, flareSize);
                        fGrad.addColorStop(0, '#fff');
                        fGrad.addColorStop(0.2, col);
                        fGrad.addColorStop(1, 'transparent');
                        hx.beginPath(); hx.arc(x, y, flareSize, 0, Math.PI * 2);
                        hx.fillStyle = fGrad; hx.fill();

                        // Cross flare lines
                        hx.strokeStyle = '#fff'; hx.lineWidth = 1;
                        hx.beginPath(); hx.moveTo(x - flareSize, y); hx.lineTo(x + flareSize, y); hx.stroke();
                        hx.beginPath(); hx.moveTo(x, y - flareSize); hx.lineTo(x, y + flareSize); hx.stroke();
                        hx.restore();
                    }
                }
            }

            const grad = hx.createRadialGradient(x, y, 0, x, y, size * 2.5);
            grad.addColorStop(0, '#fff');
            grad.addColorStop(0.3, col);
            grad.addColorStop(1, col + '00');

            hx.beginPath();
            hx.arc(x, y, size, 0, Math.PI * 2);
            hx.fillStyle = grad;
            hx.fill();

            // Inner core
            hx.beginPath();
            hx.arc(x, y, size * 0.4, 0, Math.PI * 2);
            hx.fillStyle = '#fff';
            hx.fill();
        });
        hx.restore();
    }

    function renderHandAura(hi) {
        const h = hands[hi];
        h.particles.forEach((p, idx) => {
            p.update();
            if (p.life <= 0) {
                h.particles.splice(idx, 1);
                return;
            }
            hx.save();
            const opacity = p.life * 0.7;
            hx.globalAlpha = opacity;

            // Draw particle with glow
            const r = p.size * p.life;
            const grad = hx.createRadialGradient(p.x, p.y, 0, p.x, p.y, r);
            grad.addColorStop(0, '#fff');
            grad.addColorStop(0.3, p.color);
            grad.addColorStop(1, 'transparent');

            hx.beginPath();
            hx.arc(p.x, p.y, r, 0, Math.PI * 2);
            hx.fillStyle = grad;
            hx.shadowBlur = 15 * p.life;
            hx.shadowColor = p.color;
            hx.fill();
            hx.restore();
        });
    }

    // ── Animation loop ───────────────────────────────────────────────
    function loop() {
        px.clearRect(0, 0, W, H);
        hx.clearRect(0, 0, W, H);
        t++;

        // Global ambient
        let totalR = 0;
        portals.forEach(p => totalR += p.r / p.targetR || 0);
        audio.setPortalVolume(totalR);

        // Draw atmospheric embers
        embers.forEach(e => {
            e.update();
            e.draw(hx);
        });

        portals.forEach((_, i) => renderPortal(i));
        hands.forEach((h, i) => {
            const col = document.getElementById(h.cid).value;

            // Render ghosting/trails from history
            if (h.history.length > 1) {
                hx.save();
                h.history.forEach((oldLm, hIdx) => {
                    const ageFrac = (hIdx / h.history.length);
                    hx.globalAlpha = 0.1 * ageFrac;
                    HAND_CONNECTIONS.forEach(([a, b]) => {
                        hx.beginPath();
                        hx.moveTo((1 - oldLm[a].x) * W, oldLm[a].y * H);
                        hx.lineTo((1 - oldLm[b].x) * W, oldLm[b].y * H);
                        hx.strokeStyle = col;
                        hx.lineWidth = 0.5;
                        hx.stroke();
                    });
                });
                hx.restore();
            }

            if (h.lastLandmarks) {
                const lm = h.lastLandmarks;
                const wx = (1 - lm[9].x) * W, wy = lm[9].y * H;

                if (h.gesture === 'palm') {
                    drawMandala(hx, wx, wy, 160, t, '#fbbf24');
                }
                drawGlowHand(hx, h.lastLandmarks, col);
            }
            renderHandAura(i);
        });
        raf = requestAnimationFrame(loop);
    }

    // ── MediaPipe results ────────────────────────────────────────────
    function onResults(res) {
        const det = res.multiHandLandmarks?.length || 0;
        for (let i = det; i < 2; i++) {
            const h = hands[i];
            h.kx = new Kalman1D(); h.ky = new Kalman1D();
            h.ex = null; h.ey = null; h.lx = null; h.ly = null; h.pts = [];
            h.particles = []; h.lastLandmarks = null;
            h.gesture = ''; h.prevGesture = ''; h.gestureCount = 0;
            setG(i, 'H' + (i + 1) + ' —');
        }
        if (!det) return;

        const tips = [];
        res.multiHandLandmarks.forEach((lm, idx) => {
            if (idx > 1) return;
            const h = hands[idx];
            h.lastLandmarks = lm;

            // Add to history for motion trails
            h.history.push(lm);
            if (h.history.length > 8) h.history.shift();

            const col = document.getElementById(h.cid).value;

            // Spawn particles at key points (tips and palm)
            [0, 4, 8, 12, 16, 20].forEach(ptIdx => {
                const px = (1 - lm[ptIdx].x) * W;
                const py = lm[ptIdx].y * H;
                if (Math.random() < 0.4) {
                    h.particles.push(new AuraParticle(px, py, col));
                }
            });

            const rawX = (1 - lm[8].x) * W, rawY = lm[8].y * H;
            const wx = (1 - lm[0].x) * W, wy = lm[0].y * H;
            tips.push({ x: rawX, y: rawY });

            const { x, y } = smoothXY(idx, rawX, rawY);
            const f = getFingers(lm);
            const g = debouncedGesture(idx, classifyGesture(f), 3);

            if (g === 'fist') {
                setG(idx, 'H' + (idx + 1) + ' ✊ Portal', '#fbbf24');
                summon(idx, wx, wy);
                h.lx = null; h.ly = null; h.pts = [];
                hx.beginPath(); hx.arc(wx, wy, 16, 0, Math.PI * 2);
                hx.strokeStyle = '#fbbf24'; hx.lineWidth = 2; hx.stroke();

            } else if (g === 'palm') {
                setG(idx, 'H' + (idx + 1) + ' 🤚 Close', '#94a3b8');
                closePortal(idx);
                h.lx = null; h.ly = null; h.pts = [];

            } else if (g === 'pause') {
                setG(idx, 'H' + (idx + 1) + ' ✌️ Pause', '#f59e0b');
                h.lx = null; h.ly = null; h.pts = [];
                hx.beginPath(); hx.arc(x, y, 10, 0, Math.PI * 2);
                hx.fillStyle = 'rgba(251,191,36,0.7)'; hx.fill();

            } else if (g === 'draw') {
                setG(idx, 'H' + (idx + 1) + ' ☝️ Draw', col);
                // cursor
                hx.beginPath(); hx.arc(x, y, 8, 0, Math.PI * 2);
                hx.fillStyle = col + '99'; hx.fill();
                hx.beginPath(); hx.arc(x, y, 2.5, 0, Math.PI * 2);
                hx.fillStyle = '#fff'; hx.fill();
                // stroke
                if (h.lx !== null) {
                    const d = dist(h.lx, h.ly, x, y);
                    if (d >= 3) strokeDraw(idx, x, y);
                } else {
                    h.pts = [{ x, y }];
                }
                h.lx = x; h.ly = y;

            } else {
                setG(idx, 'H' + (idx + 1) + ' —');
                h.lx = null; h.ly = null; h.pts = [];
            }
        });

        if (tips.length === 2 && dist(tips[0].x, tips[0].y, tips[1].x, tips[1].y) < 26) {
            dx.clearRect(0, 0, W, H);
            hands.forEach(h => { h.lx = null; h.ly = null; h.pts = []; });
        }
    }

    // ── Camera ───────────────────────────────────────────────────────
    async function startCamera() {
        try {
            audio.init();
            stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'user', width: 640, height: 480 }, audio: false });
            video.srcObject = stream;
            document.getElementById('overlay-msg').style.opacity = '0';
            setTimeout(() => document.getElementById('overlay-msg').style.display = 'none', 500);
            resize();
            setStatus('Initializing...', '#fbbf24');
            hModel = new Hands({ locateFile: f => `https://cdn.jsdelivr.net/npm/@mediapipe/hands/${f}` });
            hModel.setOptions({ maxNumHands: 2, modelComplexity: 1, minDetectionConfidence: 0.8, minTrackingConfidence: 0.8 });
            hModel.onResults(onResults);
            mpCam = new Camera(video, {
                onFrame: async () => { if (hModel) await hModel.send({ image: video }); },
                width: 640, height: 480
            });
            mpCam.start();
            loop();
            setStatus('Sorcerer Supreme', '#22c55e');
            document.getElementById('startBtn').innerHTML = '<span>Stop Session</span>';
            document.getElementById('startBtn').onclick = stopCamera;
        } catch (e) { setStatus('Camera denied', '#ef4444'); }
    }

    function stopCamera() {
        stream?.getTracks().forEach(t => t.stop());
        mpCam?.stop();
        cancelAnimationFrame(raf);
        document.getElementById('overlay-msg').style.display = 'block';
        setTimeout(() => document.getElementById('overlay-msg').style.opacity = '1', 10);
        setStatus('Sanctum Closed', '#ccc');
        document.getElementById('startBtn').innerHTML = '<span>Start Camera</span>';
        document.getElementById('startBtn').onclick = startCamera;
    }

    function clearDraw() {
        dx.clearRect(0, 0, W, H);
        document.getElementById('aiResult').style.display = 'none';
    }

    function toggleFullScreen() {
        const c = document.getElementById('container');
        if (!document.fullscreenElement) {
            c.requestFullscreen().catch(err => console.error(err));
        } else {
            document.exitFullscreen();
        }
    }

    document.addEventListener('fullscreenchange', resize);

    async function recognizeText() {
        const tmp = document.createElement('canvas');
        tmp.width = W; tmp.height = H;
        const tx = tmp.getContext('2d');
        tx.drawImage(bgC, 0, 0); tx.drawImage(drawC, 0, 0);
        const b64 = tmp.toDataURL('image/png').split(',')[1];
        const re = document.getElementById('aiResult'), te = document.getElementById('aiText');
        re.style.display = 'block'; 
        te.innerHTML = '<span style="color:var(--color-primary); font-family:monospace;">CONSULTING THE ORACLE...</span>';
        
        try {
            // Note: This requires a valid API proxy or key. 
            // For demo purposes, we provide a more descriptive error if it fails.
            const r = await fetch('https://api.anthropic.com/v1/messages', {
                method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    model: 'claude-3-5-sonnet-20240620', max_tokens: 500,
                    messages: [{
                        role: 'user', content: [
                            { type: 'image', source: { type: 'base64', media_type: 'image/png', data: b64 } },
                            { type: 'text', text: 'Transcribe the air-drawn text or describe the drawing. Be concise and mystical.' }
                        ]
                    }]
                })
            });
            const d = await r.json();
            te.textContent = d.content?.[0]?.text || 'The vision is clouded. (Check API Key)';
        } catch { 
            te.textContent = 'The mystical link was severed. (Connection Failed)'; 
        }
    }

    window.addEventListener('resize', resize);
    resize();
