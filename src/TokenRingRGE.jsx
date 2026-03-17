
import { useState, useEffect, useRef, useCallback } from "react";

/* ═══════════════════════════════════════════════════════════════════
   CONSTANTS & GEOMETRY
═══════════════════════════════════════════════════════════════════ */
const N_MSS = 5;
const N_MH  = 3;
const LABELS = ["MSS-0","MSS-1","MSS-2","MSS-3","MSS-4"];
const CX = 210, CY = 210, R_RING = 140, R_MH = 72;

function mssAngle(i) { return (2 * Math.PI * i) / N_MSS - Math.PI / 2; }
function mssXY(i)    { const a = mssAngle(i); return { x: CX + R_RING * Math.cos(a), y: CY + R_RING * Math.sin(a) }; }
function mhAngle(mi, hi) {
  const base  = mssAngle(mi);
  const sweep = 0.6;
  return base + (hi - (N_MH - 1) / 2) * sweep;
}
function mhXY(mi, hi) {
  const a = mhAngle(mi, hi);
  const p = mssXY(mi);
  return { x: p.x + R_MH * Math.cos(a), y: p.y + R_MH * Math.sin(a) };
}

/* ═══════════════════════════════════════════════════════════════════
   INITIAL STATE
═══════════════════════════════════════════════════════════════════ */
const mkState = () => ({
  clock:     0,
  tokenAt:   0,
  nextSeq:   1,
  served:    0,
  nodes: Array.from({ length: N_MSS }, (_, i) => ({
    id:       i,
    label:    LABELS[i],
    hasToken: i === 0,
    granted:  null,           // mhKey of granted MH
    queue:    [],             // { seq, mhKey, mhLabel, mssId, mssLabel, ts, status }
    log:      [],             // per-MSS event strings
    mhs: Array.from({ length: N_MH }, (_, j) => ({
      key:    `${i}-${j}`,
      label:  `MH${j}`,
      mssId:  i,
      status: "idle",        // idle | requesting | in_cs
    })),
  })),
  beams:    [],              // { id, from, to, born } – broadcast animations
  phase:    "IDLE",
  globalLog: [
    { id: 0, t: 0, mss: -1, msg: "System initialised. Token at MSS-0.", color: "#f5a623" },
    { id: 1, t: 0, mss: -1, msg: "RGE replication ready across 5 MSSs.", color: "#00e5ff" },
  ],
});

/* ═══════════════════════════════════════════════════════════════════
   PURE STATE TRANSITIONS
═══════════════════════════════════════════════════════════════════ */
let _glogId = 10;
const gLog = (state, msg, color = "#aab4c8") => {
  const entry = { id: _glogId++, t: state.clock, mss: -1, msg, color };
  return { ...state, globalLog: [entry, ...state.globalLog].slice(0, 120) };
};

const mssLog = (state, mssId, msg) => {
  const nodes = state.nodes.map(n =>
    n.id === mssId
      ? { ...n, log: [{ t: state.clock, msg }, ...n.log].slice(0, 40) }
      : n
  );
  return { ...state, nodes };
};

/* Add a request from MH (mssId, mhIdx) */
const doRequest = (state, mssId, mhIdx) => {
  const node = state.nodes[mssId];
  const mh   = node.mhs[mhIdx];
  if (mh.status !== "idle") return state;

  const seq  = state.nextSeq;
  const ts   = state.clock;
  const req  = { seq, mhKey: mh.key, mhLabel: mh.label, mssId, mssLabel: node.label, ts, status: "waiting" };

  // Mark MH as requesting
  const nodes = state.nodes.map(n => ({
    ...n,
    mhs: n.mhs.map(h => h.key === mh.key ? { ...h, status: "requesting" } : h),
    // RGE: replicate to ALL MSSs
    queue: [...n.queue, { ...req }].sort((a, b) => a.seq - b.seq),
    log: n.id === mssId
      ? [{ t: state.clock, msg: `REQ #${seq} from ${mh.key} (P${seq})` }, ...n.log].slice(0, 40)
      : [{ t: state.clock, msg: `← RGE replica: REQ #${seq} from ${mh.key} (P${seq})` }, ...n.log].slice(0, 40),
  }));

  // Broadcast beams
  const beams = Array.from({ length: N_MSS }, (_, i) => ({
    id:   `beam-${seq}-${i}`,
    from: mssId,
    to:   i,
    born: Date.now(),
  })).filter(b => b.from !== b.to);

  let s = { ...state, nodes, nextSeq: seq + 1, clock: ts + 1, beams: [...state.beams, ...beams], phase: "REQUESTING" };
  s = gLog(s, `[T=${ts}] ${mh.key} (${node.label}) requests CS → broadcast to all MSSs. Priority P${seq}`, "#7ec8e3");
  return s;
};

/* Grant CS: token-holder grants to highest-priority waiting request IN ITS OWN CELL */
const doGrant = state => {
  const tkNode = state.nodes[state.tokenAt];
  // highest priority = lowest seq, only waiting reqs
  const candidates = tkNode.queue.filter(r => r.status === "waiting");
  if (!candidates.length) return gLog(state, `[T=${state.clock}] ${tkNode.label}: no waiting requests.`, "#888");

  const top = candidates[0]; // already sorted by seq

  const nodes = state.nodes.map(n => ({
    ...n,
    mhs:     n.mhs.map(h => h.key === top.mhKey ? { ...h, status: "in_cs" } : h),
    queue:   n.queue.map(r => r.seq === top.seq ? { ...r, status: "granted" } : r),
    granted: n.id === state.tokenAt ? top.mhKey : n.granted,
    log: n.id === state.tokenAt
      ? [{ t: state.clock, msg: `GRANT #${top.seq} → ${top.mhKey} (highest P${top.seq})` }, ...n.log].slice(0, 40)
      : [{ t: state.clock, msg: `← RGE: GRANT #${top.seq} ack'd` }, ...n.log].slice(0, 40),
  }));

  let s = { ...state, nodes, clock: state.clock + 1, phase: "IN_CS" };
  s = gLog(s, `[T=${state.clock}] ${tkNode.label} GRANTS CS to ${top.mhKey} — Priority P${top.seq} (highest in queue)`, "#00ff7f");
  return s;
};

/* Release CS, pass token */
const doRelease = state => {
  const tkNode  = state.nodes[state.tokenAt];
  const grantedKey = tkNode.granted;
  if (!grantedKey) {
    // just pass token
    return passToken(state);
  }

  // Remove served entry from ALL queues; reset MH
  const nodes = state.nodes.map(n => ({
    ...n,
    mhs:     n.mhs.map(h => h.key === grantedKey ? { ...h, status: "idle" } : h),
    queue:   n.queue.filter(r => r.mhKey !== grantedKey),
    granted: n.id === state.tokenAt ? null : n.granted,
    log: [{ t: state.clock, msg: `RELEASE: ${grantedKey} freed. Entry purged.` }, ...n.log].slice(0, 40),
  }));

  let s = { ...state, nodes, served: state.served + 1, clock: state.clock + 1 };
  s = gLog(s, `[T=${state.clock}] ${grantedKey} releases CS. RGE purge across all queues.`, "#f5a623");
  return passToken(s);
};

const passToken = state => {
  const from = state.tokenAt;
  const to   = (from + 1) % N_MSS;
  const nodes = state.nodes.map(n => ({ ...n, hasToken: n.id === to }));
  let s = { ...state, nodes, tokenAt: to, clock: state.clock + 1, phase: "IDLE" };
  s = gLog(s, `[T=${state.clock}] Token passed: ${LABELS[from]} → ${LABELS[to]}`, "#f5a623");
  return s;
};

/* Random auto-step */
const autoStep = state => {
  const phase = state.phase;

  if (phase === "IN_CS") return doRelease(state);
  if (phase === "REQUESTING") {
    // 50% chance to add another request before granting
    if (Math.random() > 0.55) {
      const idle = state.nodes.flatMap(n =>
        n.mhs.filter(h => h.status === "idle").map(h => ({ mssId: n.id, mhIdx: n.mhs.indexOf(h) }))
      );
      if (idle.length) {
        const pick = idle[Math.floor(Math.random() * idle.length)];
        let s = doRequest(state, pick.mssId, pick.mhIdx);
        return doGrant(s);
      }
    }
    return doGrant(state);
  }

  // IDLE — generate a random request
  const idle = state.nodes.flatMap(n =>
    n.mhs.filter(h => h.status === "idle").map(h => ({ mssId: n.id, mhIdx: n.mhs.indexOf(h) }))
  );
  if (!idle.length) return doRelease(state);
  const pick = idle[Math.floor(Math.random() * idle.length)];
  // Maybe 2 requests
  let s = doRequest(state, pick.mssId, pick.mhIdx);
  if (Math.random() > 0.4) {
    const idle2 = s.nodes.flatMap(n =>
      n.mhs.filter(h => h.status === "idle").map(h => ({ mssId: n.id, mhIdx: n.mhs.indexOf(h) }))
    );
    if (idle2.length) {
      const pick2 = idle2[Math.floor(Math.random() * idle2.length)];
      s = doRequest(s, pick2.mssId, pick2.mhIdx);
    }
  }
  return s;
};

/* ═══════════════════════════════════════════════════════════════════
   PALETTE
═══════════════════════════════════════════════════════════════════ */
const C = {
  bg:       "#08090d",
  panel:    "#0d0f15",
  border:   "#1c2235",
  token:    "#f5a623",
  tokenGlow:"rgba(245,166,35,0.35)",
  cyan:     "#00e5ff",
  green:    "#00e676",
  yellow:   "#ffe57f",
  red:      "#ff5252",
  purple:   "#b388ff",
  mssIdle:  "#0d1a2e",
  mssBorder:"#1e3a5f",
  mhIdle:   "#111827",
  text:     "#c9d5e8",
  dim:      "#4a5a78",
};

/* ═══════════════════════════════════════════════════════════════════
   COMPONENT
═══════════════════════════════════════════════════════════════════ */
export default function TokenRingRGE() {
  const [S, setS]             = useState(mkState);
  const [running, setRunning] = useState(false);
  const [speed, setSpeed]     = useState(900);
  const [beamTs, setBeamTs]   = useState({});   // beam id → start time for CSS anim
  const [selMSS, setSelMSS]   = useState(0);    // which MSS queue/log tab is shown
  const [tab, setTab]         = useState("queue"); // "queue" | "log"
  const [flash, setFlash]     = useState({});   // nodeId → color
  const intervalRef           = useRef(null);
  const stepRef               = useRef(0);

  /* Clear beams after animation */
  useEffect(() => {
    if (!S.beams.length) return;
    const t = setTimeout(() => setS(p => ({ ...p, beams: [] })), 700);
    return () => clearTimeout(t);
  }, [S.beams.length]);

  /* Auto run */
  useEffect(() => {
    if (running) {
      intervalRef.current = setInterval(() => {
        setS(prev => autoStep(prev));
      }, speed);
    } else {
      clearInterval(intervalRef.current);
    }
    return () => clearInterval(intervalRef.current);
  }, [running, speed]);

  /* Flash helper */
  const triggerFlash = (nodeId, color) => {
    setFlash(f => ({ ...f, [nodeId]: color }));
    setTimeout(() => setFlash(f => { const nf = { ...f }; delete nf[nodeId]; return nf; }), 400);
  };

  const handleRequest = (mssId, mhIdx) => {
    setS(p => doRequest(p, mssId, mhIdx));
    triggerFlash(`mss-${mssId}`, C.cyan);
  };
  const handleGrant  = () => { setS(p => doGrant(p));   triggerFlash(`mss-${S.tokenAt}`, C.green); };
  const handleRelease= () => { setS(p => doRelease(p)); triggerFlash(`mss-${S.tokenAt}`, C.token); };
  const handleReset  = () => { setRunning(false); setS(mkState()); stepRef.current = 0; };

  /* ─ derived ─ */
  const tkNode = S.nodes[S.tokenAt];
  const canGrant = tkNode.queue.some(r => r.status === "waiting");
  const canRelease = !!tkNode.granted;

  /* ─── STYLES ─── */
  const F = {
    root: {
      display: "flex", flexDirection: "column", height: "100vh", overflow: "hidden",
      background: C.bg, color: C.text, fontFamily: "'Courier New', Courier, monospace",
    },
    header: {
      flexShrink: 0, display: "flex", alignItems: "center", justifyContent: "space-between",
      padding: "0 16px", height: 46, borderBottom: `1px solid ${C.border}`,
      background: "linear-gradient(180deg,#0e1018,#08090d)",
    },
    titleBar: { display: "flex", alignItems: "center", gap: 14 },
    title: { fontSize: 13, fontWeight: "bold", letterSpacing: 3, color: C.token, textTransform: "uppercase" },
    subtitle: { fontSize: 10, color: C.dim, letterSpacing: 2 },
    badge: {
      fontSize: 10, padding: "2px 8px", border: `1px solid ${C.border}`,
      background: C.panel, borderRadius: 2, color: C.dim, letterSpacing: 1,
    },
    body: { flex: 1, display: "flex", overflow: "hidden" },
    leftCol: { width: 440, flexShrink: 0, display: "flex", flexDirection: "column", borderRight: `1px solid ${C.border}` },
    rightCol: { flex: 1, display: "flex", flexDirection: "column", overflow: "hidden" },
  };

  /* ─── BUTTON ─── */
  const Btn = ({ label, onClick, color = C.cyan, disabled = false, small = false }) => {
    const [hov, setHov] = useState(false);
    return (
      <button
        onClick={onClick} disabled={disabled}
        onMouseEnter={() => setHov(true)} onMouseLeave={() => setHov(false)}
        style={{
          fontSize: small ? 9 : 10, padding: small ? "2px 8px" : "4px 12px",
          border: `1px solid ${disabled ? C.border : color}`,
          background: hov && !disabled ? `${color}18` : "transparent",
          color: disabled ? C.dim : color, cursor: disabled ? "default" : "pointer",
          borderRadius: 2, letterSpacing: 1, fontFamily: "inherit", transition: "background 0.15s",
        }}
      >{label}</button>
    );
  };

  /* ─── STATUS DOT ─── */
  const mhColor = (status) =>
    status === "in_cs" ? C.green : status === "requesting" ? C.yellow : C.dim;

  /* ─── SVG RING ─── */
  const Ring = () => {
    const tkPos = mssXY(S.tokenAt);
    return (
      <svg viewBox="0 0 420 420" style={{ width: "100%", height: "100%", display: "block" }}>
        <defs>
          <filter id="glow-gold" x="-60%" y="-60%" width="220%" height="220%">
            <feGaussianBlur in="SourceGraphic" stdDeviation="5" result="b" />
            <feMerge><feMergeNode in="b" /><feMergeNode in="SourceGraphic" /></feMerge>
          </filter>
          <filter id="glow-cyan" x="-60%" y="-60%" width="220%" height="220%">
            <feGaussianBlur in="SourceGraphic" stdDeviation="3" result="b" />
            <feMerge><feMergeNode in="b" /><feMergeNode in="SourceGraphic" /></feMerge>
          </filter>
          <filter id="glow-green" x="-60%" y="-60%" width="220%" height="220%">
            <feGaussianBlur in="SourceGraphic" stdDeviation="3" result="b" />
            <feMerge><feMergeNode in="b" /><feMergeNode in="SourceGraphic" /></feMerge>
          </filter>
          <radialGradient id="rg-bg" cx="50%" cy="50%" r="50%">
            <stop offset="0%" stopColor="#0d1120" />
            <stop offset="100%" stopColor="#08090d" />
          </radialGradient>
          <style>{`
            @keyframes beamFly {
              0%   { stroke-dashoffset: 200; opacity: 0.9; }
              80%  { stroke-dashoffset: 0;   opacity: 0.7; }
              100% { stroke-dashoffset: 0;   opacity: 0;   }
            }
            @keyframes tokenPulse {
              0%,100% { r: 9; opacity: 1; }
              50%     { r: 13; opacity: 0.6; }
            }
            @keyframes reqPing {
              0%   { r: 7;  opacity: 0.8; }
              100% { r: 18; opacity: 0;   }
            }
            @keyframes csGlow {
              0%,100% { opacity: 0.15; }
              50%     { opacity: 0.45; }
            }
            @keyframes tokenFloat {
              0%,100% { transform: translateY(0px); }
              50%     { transform: translateY(-3px); }
            }
          `}</style>
        </defs>

        {/* Background */}
        <circle cx={CX} cy={CY} r={200} fill="url(#rg-bg)" />

        {/* Ring guide circle */}
        <circle cx={CX} cy={CY} r={R_RING} fill="none"
          stroke={C.border} strokeWidth="1" strokeDasharray="4 8" opacity="0.6" />

        {/* ── Ring edges (directed arcs) ── */}
        {Array.from({ length: N_MSS }, (_, i) => {
          const a = mssXY(i), b = mssXY((i + 1) % N_MSS);
          const isTokEdge = i === S.tokenAt;
          return (
            <g key={`edge-${i}`}>
              <line x1={a.x} y1={a.y} x2={b.x} y2={b.y}
                stroke={isTokEdge ? C.token : C.border}
                strokeWidth={isTokEdge ? 2 : 1.2}
                strokeDasharray={isTokEdge ? "6 4" : "none"}
                opacity={isTokEdge ? 0.8 : 0.5} />
              {/* Arrow at midpoint */}
              {(() => {
                const mx = (a.x + b.x) / 2, my = (a.y + b.y) / 2;
                const ang2 = Math.atan2(b.y - a.y, b.x - a.x) * 180 / Math.PI;
                return (
                  <text x={mx} y={my} textAnchor="middle" dominantBaseline="middle"
                    fontSize="9" fill={isTokEdge ? C.token : C.dim}
                    transform={`rotate(${ang2},${mx},${my})`} opacity={isTokEdge ? 1 : 0.5}>▶</text>
                );
              })()}
            </g>
          );
        })}

        {/* ── Broadcast beams ── */}
        {S.beams.map(beam => {
          const from = mssXY(beam.from), to = mssXY(beam.to);
          const len = Math.hypot(to.x - from.x, to.y - from.y);
          return (
            <line key={beam.id}
              x1={from.x} y1={from.y} x2={to.x} y2={to.y}
              stroke={C.cyan} strokeWidth="1.5" opacity="0"
              strokeDasharray={`${len} ${len}`} strokeDashoffset={len}
              style={{ animation: "beamFly 0.65s ease-out forwards" }} />
          );
        })}

        {/* ── MH nodes ── */}
        {S.nodes.flatMap(node =>
          node.mhs.map((mh, hi) => {
            const { x, y } = mhXY(node.id, hi);
            const { x: mx2, y: my2 } = mssXY(node.id);
            const col = mhColor(mh.status);
            return (
              <g key={mh.key}>
                {/* Connection line */}
                <line x1={mx2} y1={my2} x2={x} y2={y}
                  stroke={mh.status === "requesting" ? C.yellow : mh.status === "in_cs" ? C.green : C.border}
                  strokeWidth="1" strokeDasharray={mh.status !== "idle" ? "3 3" : "none"}
                  opacity={mh.status !== "idle" ? 0.7 : 0.3} />
                {/* Ping ring for requesting */}
                {mh.status === "requesting" && (
                  <circle cx={x} cy={y} r={7} fill="none" stroke={C.yellow} strokeWidth="1.5"
                    style={{ animation: "reqPing 1s ease-out infinite" }} />
                )}
                {/* MH circle */}
                <circle cx={x} cy={y} r={8} fill={C.mhIdle}
                  stroke={col} strokeWidth={mh.status !== "idle" ? 1.8 : 1}
                  filter={mh.status === "in_cs" ? "url(#glow-green)" : "none"}
                  style={{ cursor: "pointer" }}
                  onClick={() => handleRequest(node.id, hi)} />
                <text x={x} y={y} textAnchor="middle" dominantBaseline="middle"
                  fontSize="5.5" fill={col} fontFamily="'Courier New',monospace"
                  style={{ cursor: "pointer", userSelect: "none" }}
                  onClick={() => handleRequest(node.id, hi)}>{mh.label}</text>
                {/* CS badge */}
                {mh.status === "in_cs" && (
                  <text x={x} y={y - 15} textAnchor="middle" fontSize="6"
                    fill={C.green} fontWeight="bold">CS</text>
                )}
                {mh.status === "requesting" && (
                  <text x={x} y={y - 15} textAnchor="middle" fontSize="6"
                    fill={C.yellow}>REQ</text>
                )}
              </g>
            );
          })
        )}

        {/* ── MSS nodes ── */}
        {S.nodes.map(node => {
          const { x, y } = mssXY(node.id);
          const isTok  = node.hasToken;
          const isFlash = flash[`mss-${node.id}`];
          const hasCS  = !!node.granted;
          const qWait  = node.queue.filter(r => r.status === "waiting").length;
          return (
            <g key={`mss-${node.id}`}>
              {/* Token glow halo */}
              {isTok && (
                <>
                  <circle cx={x} cy={y} r={28} fill={C.tokenGlow}
                    style={{ animation: "tokenPulse 1.8s ease-in-out infinite" }} />
                  <circle cx={x} cy={y} r={28} fill="none"
                    stroke={C.token} strokeWidth="1.5" opacity="0.4" />
                </>
              )}
              {/* Flash overlay */}
              {isFlash && (
                <circle cx={x} cy={y} r={26} fill={isFlash} opacity="0.3" />
              )}
              {/* CS active ring */}
              {hasCS && (
                <circle cx={x} cy={y} r={26} fill="none"
                  stroke={C.green} strokeWidth="1.5"
                  style={{ animation: "csGlow 1.2s ease-in-out infinite" }} />
              )}
              {/* MSS body */}
              <circle cx={x} cy={y} r={22} fill={C.mssIdle}
                stroke={isTok ? C.token : hasCS ? C.green : C.mssBorder}
                strokeWidth={isTok ? 2.5 : 1.5}
                filter={isTok ? "url(#glow-gold)" : "none"} />
              {/* Label */}
              <text x={x} y={y - 5} textAnchor="middle" dominantBaseline="middle"
                fontSize="7" fill={isTok ? C.token : C.cyan}
                fontFamily="'Courier New',monospace" fontWeight="bold">
                {node.label.replace("MSS-", "MSS")}
              </text>
              <text x={x} y={y + 6} textAnchor="middle" dominantBaseline="middle"
                fontSize="6" fill={isTok ? C.token : C.dim}
                fontFamily="'Courier New',monospace">
                {node.label.replace("MSS-", "#")}
              </text>
              {/* Queue badge */}
              {qWait > 0 && (
                <>
                  <circle cx={x + 18} cy={y - 18} r={8} fill="#1a0a00" stroke={C.token} strokeWidth="1" />
                  <text x={x + 18} y={y - 18} textAnchor="middle" dominantBaseline="middle"
                    fontSize="7.5" fill={C.token} fontWeight="bold">{qWait}</text>
                </>
              )}
              {/* Token indicator underneath */}
              {isTok && (
                <g style={{ animation: "tokenFloat 2s ease-in-out infinite" }}>
                  <circle cx={x} cy={y + 32} r={5} fill={C.token}
                    filter="url(#glow-gold)" />
                  <text x={x} y={y + 44} textAnchor="middle" fontSize="6"
                    fill={C.token} opacity="0.8">TOKEN</text>
                </g>
              )}
            </g>
          );
        })}

        {/* Center label */}
        <circle cx={CX} cy={CY} r={26} fill="#0a0c14" stroke={C.border} strokeWidth="1" />
        <text x={CX} y={CY - 6} textAnchor="middle" fontSize="6.5"
          fill={C.dim} fontFamily="'Courier New',monospace" letterSpacing="1">LOGICAL</text>
        <text x={CX} y={CY + 4} textAnchor="middle" fontSize="6.5"
          fill={C.dim} fontFamily="'Courier New',monospace" letterSpacing="1">RING</text>
        <text x={CX} y={CY + 14} textAnchor="middle" fontSize="5.5"
          fill="#2a3a55" fontFamily="'Courier New',monospace">RGE</text>
      </svg>
    );
  };

  /* ─── STATUS COLORS ─── */
  const statusColor = s => s === "granted" ? C.green : s === "waiting" ? C.yellow : C.dim;
  const statusIcon  = s => s === "granted" ? "✓" : s === "waiting" ? "⏳" : "✗";

  /* ─── PHASE BADGE ─── */
  const phaseColors = {
    IDLE:       { color: C.dim,    label: "IDLE" },
    REQUESTING: { color: C.cyan,   label: "BROADCASTING" },
    IN_CS:      { color: C.green,  label: "CS ACTIVE" },
  };
  const ph = phaseColors[S.phase] || phaseColors.IDLE;

  /* ─── RENDER ─── */
  return (
    <div style={F.root}>
      {/* ════ HEADER ════ */}
      <div style={F.header}>
        <div style={F.titleBar}>
          <span style={F.title}>Token·Ring</span>
          <span style={{ ...F.subtitle, color: C.token }}>RGE Replication</span>
          <span style={F.subtitle}>Mutual Exclusion Algorithm</span>
        </div>
        <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
          <span style={F.badge}>T=<span style={{ color: C.cyan }}>{S.clock}</span></span>
          <span style={F.badge}>TOKEN@<span style={{ color: C.token }}>{LABELS[S.tokenAt]}</span></span>
          <span style={F.badge}>SERVED:<span style={{ color: C.green }}>{S.served}</span></span>
          <span style={{ ...F.badge, color: ph.color, borderColor: `${ph.color}44` }}>◆ {ph.label}</span>
        </div>
      </div>

      {/* ════ BODY ════ */}
      <div style={F.body}>
        {/* ── LEFT: Ring + Controls ── */}
        <div style={F.leftCol}>
          {/* Ring SVG */}
          <div style={{ flex: 1, padding: "4px 8px", minHeight: 0 }}>
            <Ring />
          </div>

          {/* Legend */}
          <div style={{
            flexShrink: 0, display: "flex", gap: 14, padding: "5px 12px",
            borderTop: `1px solid ${C.border}`, fontSize: 9, color: C.dim,
            flexWrap: "wrap",
          }}>
            {[
              [C.token,  "MSS w/ token"],
              [C.cyan,   "MSS idle"],
              [C.yellow, "MH requesting"],
              [C.green,  "MH in CS"],
              [C.dim,    "MH idle"],
            ].map(([col, lbl]) => (
              <span key={lbl} style={{ display: "flex", alignItems: "center", gap: 4 }}>
                <span style={{ width: 7, height: 7, borderRadius: "50%", background: col, display: "inline-block" }} />
                {lbl}
              </span>
            ))}
            <span style={{ color: "#1e3a5f" }}>• Click MH to request</span>
          </div>

          {/* Controls */}
          <div style={{
            flexShrink: 0, display: "flex", gap: 8, padding: "8px 12px",
            borderTop: `1px solid ${C.border}`, alignItems: "center", flexWrap: "wrap",
          }}>
            <Btn
              label={running ? "⏸ PAUSE" : "▶ AUTO"}
              color={running ? C.red : C.cyan}
              onClick={() => setRunning(r => !r)}
            />
            <Btn label="⊕ REQUEST" color={C.yellow}
              onClick={() => {
                const idle = S.nodes.flatMap(n =>
                  n.mhs.filter(h => h.status === "idle").map(h => ({ mssId: n.id, mhIdx: n.mhs.indexOf(h) }))
                );
                if (idle.length) {
                  const p = idle[Math.floor(Math.random() * idle.length)];
                  handleRequest(p.mssId, p.mhIdx);
                }
              }}
            />
            <Btn label="✓ GRANT" color={C.green}   onClick={handleGrant}   disabled={!canGrant} />
            <Btn label="⇒ RELEASE" color={C.token} onClick={handleRelease} disabled={!canRelease} />
            <Btn label="↺ RESET" color={C.red}    onClick={handleReset}   />
            <div style={{ display: "flex", alignItems: "center", gap: 5, marginLeft: "auto" }}>
              <span style={{ fontSize: 9, color: C.dim }}>SPEED</span>
              <input type="range" min={300} max={2000} step={100} value={speed}
                onChange={e => setSpeed(+e.target.value)}
                style={{ width: 64, accentColor: C.cyan }} />
            </div>
          </div>
        </div>

        {/* ── RIGHT: Log + Queue panels ── */}
        <div style={F.rightCol}>

          {/* ── Global Event Log (top half) ── */}
          <div style={{
            flex: "0 0 50%", display: "flex", flexDirection: "column",
            borderBottom: `1px solid ${C.border}`, overflow: "hidden",
          }}>
            <div style={{
              flexShrink: 0, padding: "5px 12px", borderBottom: `1px solid ${C.border}`,
              background: C.panel, display: "flex", justifyContent: "space-between", alignItems: "center",
            }}>
              <span style={{ fontSize: 9, color: C.dim, letterSpacing: 2 }}>// GLOBAL EVENT LOG</span>
              <span style={{ fontSize: 9, color: C.border }}>{S.globalLog.length} events</span>
            </div>
            <div style={{ flex: 1, overflowY: "auto", padding: "4px 0" }}>
              {S.globalLog.map(e => (
                <div key={e.id} style={{
                  display: "flex", gap: 8, padding: "2px 12px",
                  borderBottom: `1px solid ${C.border}22`,
                  fontSize: 10, lineHeight: 1.5,
                }}>
                  <span style={{ color: C.border, minWidth: 40, flexShrink: 0, fontSize: 9 }}>T={String(e.t).padStart(3, "0")}</span>
                  <span style={{ color: e.color || C.text }}>{e.msg}</span>
                </div>
              ))}
            </div>
          </div>

          {/* ── Per-MSS panels (bottom half) ── */}
          <div style={{ flex: "0 0 50%", display: "flex", flexDirection: "column", overflow: "hidden" }}>
            {/* MSS selector tabs */}
            <div style={{
              flexShrink: 0, display: "flex", borderBottom: `1px solid ${C.border}`,
              background: C.panel,
            }}>
              {S.nodes.map(n => {
                const isTok = n.hasToken;
                const qLen  = n.queue.length;
                const active = selMSS === n.id;
                return (
                  <div key={n.id}
                    onClick={() => setSelMSS(n.id)}
                    style={{
                      flex: 1, padding: "5px 4px", textAlign: "center", cursor: "pointer",
                      fontSize: 9, letterSpacing: 1, borderRight: `1px solid ${C.border}`,
                      background: active ? "#0d1a2e" : "transparent",
                      color: active ? C.cyan : isTok ? C.token : C.dim,
                      borderBottom: active ? `2px solid ${isTok ? C.token : C.cyan}` : "2px solid transparent",
                      transition: "all 0.15s",
                    }}>
                    <div style={{ fontWeight: active ? "bold" : "normal" }}>
                      {isTok ? "⬡" : "○"} {n.label.replace("MSS-", "#")}
                    </div>
                    <div style={{ fontSize: 8, color: qLen > 0 ? C.yellow : C.border }}>
                      {qLen}Q
                    </div>
                  </div>
                );
              })}
              {/* Queue / Log tab toggle */}
              <div style={{
                display: "flex", flexDirection: "column", borderLeft: `1px solid ${C.border}`,
                fontSize: 8,
              }}>
                {["queue", "log"].map(t => (
                  <div key={t} onClick={() => setTab(t)} style={{
                    flex: 1, padding: "3px 8px", cursor: "pointer", textAlign: "center",
                    color: tab === t ? C.cyan : C.dim,
                    background: tab === t ? "#0d1a2e" : "transparent",
                    borderBottom: t === "queue" ? `1px solid ${C.border}` : "none",
                    letterSpacing: 1,
                  }}>{t.toUpperCase()}</div>
                ))}
              </div>
            </div>

            {/* Selected MSS content */}
            {(() => {
              const node = S.nodes[selMSS];
              if (!node) return null;
              return (
                <div style={{ flex: 1, overflow: "hidden", display: "flex", flexDirection: "column" }}>
                  {/* MSS header */}
                  <div style={{
                    flexShrink: 0, padding: "4px 12px", borderBottom: `1px solid ${C.border}`,
                    display: "flex", gap: 12, alignItems: "center", fontSize: 9,
                  }}>
                    <span style={{ color: node.hasToken ? C.token : C.cyan, fontWeight: "bold", letterSpacing: 2 }}>
                      {node.label} {node.hasToken ? "★ TOKEN HOLDER" : ""}
                    </span>
                    {node.granted && (
                      <span style={{ color: C.green }}>CS→ {node.granted}</span>
                    )}
                    <span style={{ color: C.dim }}>Queue: {node.queue.length} entries</span>
                  </div>

                  {/* QUEUE TAB */}
                  {tab === "queue" && (
                    <div style={{ flex: 1, overflowY: "auto" }}>
                      {node.queue.length === 0 ? (
                        <div style={{ padding: 16, color: C.border, fontSize: 10, textAlign: "center" }}>
                          — queue empty —
                        </div>
                      ) : (
                        <>
                          {/* Column headers */}
                          <div style={{
                            display: "grid",
                            gridTemplateColumns: "28px 50px 70px 90px 1fr 45px",
                            gap: 4, padding: "4px 12px",
                            fontSize: 8, color: C.dim, borderBottom: `1px solid ${C.border}`,
                            background: C.panel, position: "sticky", top: 0,
                          }}>
                            <span>#</span><span>Seq</span><span>MH</span>
                            <span>From MSS</span><span>Timestamp</span><span>Status</span>
                          </div>
                          {node.queue.map((r, qi) => {
                            const isTop = qi === 0 && r.status === "waiting";
                            return (
                              <div key={r.seq} style={{
                                display: "grid",
                                gridTemplateColumns: "28px 50px 70px 90px 1fr 45px",
                                gap: 4, padding: "4px 12px",
                                fontSize: 9.5, alignItems: "center",
                                borderBottom: `1px solid ${C.border}22`,
                                background: isTop
                                  ? "rgba(245,166,35,0.07)"
                                  : r.status === "granted"
                                    ? "rgba(0,230,118,0.06)"
                                    : "transparent",
                              }}>
                                <span style={{ color: C.dim }}>{qi + 1}</span>
                                <span style={{
                                  color: isTop ? C.token : C.text,
                                  fontWeight: isTop ? "bold" : "normal",
                                }}>P{r.seq}</span>
                                <span style={{ color: C.cyan }}>{r.mhKey}</span>
                                <span style={{ color: C.dim, fontSize: 8.5 }}>{r.mssLabel}</span>
                                <span style={{ color: C.dim, fontSize: 8.5 }}>T={r.ts}</span>
                                <span style={{
                                  color: statusColor(r.status), fontSize: 8,
                                  display: "flex", alignItems: "center", gap: 3,
                                }}>
                                  {statusIcon(r.status)} {r.status}
                                </span>
                              </div>
                            );
                          })}
                          {/* Priority key */}
                          <div style={{
                            padding: "6px 12px", fontSize: 8, color: C.dim,
                            borderTop: `1px solid ${C.border}`,
                            background: C.panel,
                          }}>
                            ↑ Sorted by sequence (P1 = highest priority). Token holder grants P1 first.
                            {node.hasToken && node.queue.length > 0 && (
                              <span style={{ color: C.token, marginLeft: 8 }}>
                                ► Next grant: {node.queue.find(r => r.status === "waiting")?.mhKey || "—"}
                              </span>
                            )}
                          </div>
                        </>
                      )}
                    </div>
                  )}

                  {/* LOG TAB */}
                  {tab === "log" && (
                    <div style={{ flex: 1, overflowY: "auto" }}>
                      {node.log.length === 0 ? (
                        <div style={{ padding: 16, color: C.border, fontSize: 10, textAlign: "center" }}>
                          — no events yet —
                        </div>
                      ) : (
                        node.log.map((e, i) => {
                          const isRge   = e.msg.startsWith("← RGE");
                          const isGrant = e.msg.startsWith("GRANT");
                          const isRel   = e.msg.startsWith("RELEASE");
                          const col = isGrant ? C.green : isRel ? C.token : isRge ? C.purple : C.cyan;
                          return (
                            <div key={i} style={{
                              display: "flex", gap: 8, padding: "3px 12px",
                              borderBottom: `1px solid ${C.border}22`, fontSize: 9.5,
                            }}>
                              <span style={{ color: C.border, fontSize: 8, minWidth: 40, flexShrink: 0 }}>T={String(e.t).padStart(3, "0")}</span>
                              <span style={{ color: col }}>{e.msg}</span>
                            </div>
                          );
                        })
                      )}
                    </div>
                  )}
                </div>
              );
            })()}
          </div>
        </div>
      </div>

      {/* ════ BOTTOM STATUS BAR ════ */}
      <div style={{
        flexShrink: 0, display: "flex", gap: 16, padding: "4px 14px",
        borderTop: `1px solid ${C.border}`, background: C.panel,
        fontSize: 9, color: C.dim, alignItems: "center",
      }}>
        <span>Ring: {LABELS.join(" → ")} → {LABELS[0]}</span>
        <span style={{ marginLeft: "auto" }}>
          RGE: Every request replicated to all {N_MSS} MSSs simultaneously
        </span>
        <span style={{ color: C.border }}>
          Priority = sequence number (lower seq = higher priority)
        </span>
      </div>
    </div>
  );
}
