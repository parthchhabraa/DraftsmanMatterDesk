// Injected by the desk into every page the kiosk opens that is not the desk itself
// (Claude artifacts, the claude.ai sign-in). Adds:
//   - a "Back to desk" button
//   - a touch keyboard that types through Chromium's own input pipeline
//     (the desk turns each key into Input.insertText / a real key event)
// Everything lives in a closed shadow root so the page's CSS cannot touch it.
// a parthchhabra production
(() => {
  if (window.top !== window || location.origin === "__ORIGIN__" || location.protocol === "devtools:") return;
  if (window.__mdTools) return;
  window.__mdTools = true;

  const send = (msg) => console.debug("__KEYMARK__" + JSON.stringify(msg));
  const ROWS = {
    abc: ["1234567890", "qwertyuiop", "asdfghjkl", "zxcvbnm"],
    sym: ["1234567890", "-/:;()&@\"", ".,?!'#%*+=", "_\\|~<>$[]"],
  };
  let bodyPad = null, host, root, kb, bar, shift = false, mode = "abc", open = false, holdTimer;

  const css = `
    :host { all: initial; }
    * { box-sizing: border-box; font-family: system-ui, sans-serif; -webkit-tap-highlight-color: transparent; user-select: none; }
    .bar { position: fixed; left: 12px; bottom: 12px; display: flex; gap: 8px; z-index: 2147483647; transition: bottom 120ms ease-out; }
    .bar button { height: 48px; padding: 0 18px; border: 0; border-radius: 2px; font-weight: 700; font-size: 15px; background: #d49a4a; color: #1a1206; }
    .bar button.ghost { background: #0e2a22; color: #e6e9dc; box-shadow: inset 0 0 0 1px #2d6552; font-weight: 400; }
    .kb { position: fixed; left: 0; right: 0; bottom: 0; z-index: 2147483646; background: #0a201a; border-top: 1px solid #2d6552;
          padding: 8px; display: none; flex-direction: column; gap: 6px; }
    .kb.open { display: flex; }
    .r { display: flex; gap: 6px; }
    .r button { flex: 1; height: 44px; border: 0; border-radius: 2px; background: #0e2a22; color: #e6e9dc;
                box-shadow: inset 0 0 0 1px #2d6552; font-size: 19px; padding: 0; }
    .r button:active, .r button.on { background: #d49a4a; color: #1a1206; box-shadow: none; }
    .r button.mod { font-size: 13px; color: #9db4a8; flex: 1.5; }
    .r button.wide { flex: 5; font-size: 14px; color: #9db4a8; }
    .r button.go { background: #d49a4a; color: #1a1206; font-size: 14px; font-weight: 700; box-shadow: none; flex: 2; }
    .r button.chip { font-size: 14px; flex: 1.4; }
  `;

  function key(label, cls, fn, repeat) {
    const b = document.createElement("button");
    b.textContent = label;
    if (cls) b.className = cls;
    // pointerdown + preventDefault keeps focus in the page's text box
    b.addEventListener("pointerdown", (e) => {
      e.preventDefault(); e.stopPropagation(); fn();
      if (repeat) holdTimer = setInterval(fn, 90);
    });
    for (const ev of ["pointerup", "pointerleave", "pointercancel"]) b.addEventListener(ev, () => clearInterval(holdTimer));
    b.addEventListener("mousedown", (e) => e.preventDefault());
    return b;
  }

  function type(t) {
    send({ text: shift ? t.toUpperCase() : t });
    if (shift) { shift = false; build(); }
  }

  function build() {
    kb.replaceChildren();
    const rows = ROWS[mode];
    rows.forEach((row, i) => {
      const r = document.createElement("div"); r.className = "r";
      if (i === 3 && mode === "abc") r.append(key("shift", "mod" + (shift ? " on" : ""), () => { shift = !shift; build(); }));
      for (const c of row) r.append(key(shift ? c.toUpperCase() : c, "", () => type(c)));
      if (i === 3) r.append(key("delete", "mod", () => send({ key: "Backspace" }), true));
      kb.append(r);
    });
    const last = document.createElement("div"); last.className = "r";
    last.append(
      key(mode === "abc" ? "123" : "abc", "mod", () => { mode = mode === "abc" ? "sym" : "abc"; build(); }),
      key("@", "chip", () => type("@")),
      key("space", "wide", () => send({ text: " " }), true),
      key(".", "chip", () => type(".")),
      key(".com", "chip", () => send({ text: ".com" })),
      key("Hide", "mod", () => show(false)),
      key("Enter", "go", () => send({ key: "Enter" })));
    kb.append(last);
  }

  function show(on) {
    open = on;
    kb.classList.toggle("open", on);
    bar.querySelector(".kbtoggle").textContent = on ? "Hide keyboard" : "Keyboard";
    requestAnimationFrame(() => {
      // while typing the keyboard owns the bottom of the screen; its Hide key brings the buttons back
      bar.style.display = on ? "none" : "flex";
      if (document.body) {
        if (on && bodyPad == null) bodyPad = document.body.style.paddingBottom;
        document.body.style.paddingBottom = on ? `${kb.offsetHeight + 70}px` : (bodyPad || "");
        if (!on) bodyPad = null;
      }
      const el = document.activeElement;
      if (on && el && el !== document.body) el.scrollIntoView({ block: "center", behavior: "smooth" });
    });
  }

  const editable = (el) => el && (el.isContentEditable ||
    (el.tagName === "TEXTAREA") ||
    (el.tagName === "INPUT" && !["checkbox", "radio", "button", "submit", "range", "color", "file", "hidden", "image", "reset"].includes((el.type || "").toLowerCase())));

  function mount() {
    if (host && host.isConnected) return;
    host = document.createElement("matterdesk-tools");
    root = host.attachShadow({ mode: "closed" });
    const style = document.createElement("style"); style.textContent = css;
    bar = document.createElement("div"); bar.className = "bar";
    const back = document.createElement("button"); back.textContent = "Back to desk";
    back.addEventListener("click", (e) => {
      e.preventDefault(); e.stopPropagation();
      send({ back: true });
      setTimeout(() => { location.href = "__DESK__"; }, 900);
    });
    const tog = document.createElement("button"); tog.className = "ghost kbtoggle"; tog.textContent = "Keyboard";
    tog.addEventListener("pointerdown", (e) => { e.preventDefault(); show(!open); });
    tog.addEventListener("mousedown", (e) => e.preventDefault());
    bar.append(back, tog);
    kb = document.createElement("div"); kb.className = "kb";
    build();
    root.append(style, kb, bar);
    (document.body || document.documentElement).appendChild(host);
  }

  // Open the keyboard by itself when a text box gets focus, close it when focus leaves.
  document.addEventListener("focusin", (e) => { if (editable(e.target)) show(true); }, true);
  document.addEventListener("focusout", () => setTimeout(() => { if (!editable(document.activeElement)) show(false); }, 250), true);

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", mount); else mount();
  setInterval(mount, 2000);   // single-page apps sometimes replace <body>
})();
