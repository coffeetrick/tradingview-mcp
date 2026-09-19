/**
 * Core logic for TradingView's built-in AI Copilot panel.
 *
 * Copilot is a TradingView-side agent with access to TradingView's own tools
 * (SMC structure, Fibonacci, moving averages, ATR, multi-timeframe, ratings).
 * This module types a question into its composer, sends it, and reads the answer
 * back out of the DOM.
 *
 * WARNING: these selectors are undocumented TradingView internals and can change
 * in any desktop update. `status()` reports which ones resolved, so breakage shows
 * up as a visible false instead of a silent empty answer.
 */
import { evaluate as _evaluate } from '../connection.js';

// Verified against TradingView Desktop 3.4.1 (Electron 41) on 2026-09-19.
export const SEL = {
  input: '[data-qa-id=copilot-composer-input]',
  send: '[data-qa-id=copilot-composer-send]',
  panel: '[data-qa-id=copilot-composer]',
  // The real "new chat" control. NOT copilot-menu-button: that is the conversation
  // history menu, which merely READS "新規チャット" while the conversation is empty —
  // clicking it reports success and clears nothing.
  newChat: '[data-qa-id=copilot-create-chat-button]',
  historyMenu: '[data-qa-id=copilot-menu-button]',
  toggle: '[data-name=copilot-dialog-button]',
  userMsg: '[data-qa-id=copilot-user-message]',
  assistantMsg: '[data-qa-id=copilot-assistant-message]',
  contentBlock: '[data-qa-id=copilot-content-block]',
  reasoningBlock: '[data-qa-id=copilot-reasoning-block]',
  usageBar: '[role=progressbar][aria-label]',
  // While Copilot is generating, a stop control replaces the send button. Detecting
  // this is load-bearing for completion detection (see waitForAnswer).
  // Verified by clicking it mid-generation: data-qa-id=copilot-composer-stop,
  // aria-label "生成を停止". Kept copilot-scoped on purpose — a loose [data-qa-id*=stop]
  // can match unrelated TradingView UI, which would pin `generating` to true forever
  // and make every later ask() refuse to send.
  stop: '[data-qa-id=copilot-composer-stop],[data-qa-id^=copilot][data-qa-id*=stop]',
};

const CHART = 'window.TradingViewApi.activeChart()';

const NO_DRAW_SUFFIX = '\n\n(Do not draw anything on the chart.)';

function _sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

function _resolve(deps) {
  return {
    evaluate: deps?.evaluate || _evaluate,
    sleep: deps?.sleep || _sleep,
  };
}

/**
 * Snapshot of everything readable without sending anything.
 * Consumes no Copilot quota.
 *
 * `selectors_ok` exists so a TradingView update shows up as a visible false instead of
 * a silent empty answer. One caveat: `selectors_ok.new_chat` is STATE-dependent, not a
 * health signal — TradingView only renders the create-chat button while a conversation
 * exists, so it reads false on an empty chat and that is normal. `input` and `send` are
 * the ones that indicate real breakage.
 */
export async function status({ _deps } = {}) {
  const { evaluate } = _resolve(_deps);
  const s = JSON.stringify(SEL);
  return await evaluate(`
    (function () {
      var S = ${s};
      var q = function (sel) { return document.querySelector(sel); };
      var inp = q(S.input);
      var bar = null;
      var bars = document.querySelectorAll(S.usageBar);
      for (var i = 0; i < bars.length; i++) {
        var btn = bars[i].closest('button');
        if (btn && (btn.getAttribute('data-qa-id') || '').indexOf('copilot-usage') !== -1) { bar = bars[i]; break; }
      }
      var A = document.querySelectorAll(S.assistantMsg);
      var U = document.querySelectorAll(S.userMsg);
      var last = A.length ? A[A.length - 1] : null;
      var lastContent = last ? last.querySelector(S.contentBlock) : null;
      var sym = null, res = null;
      try { sym = ${CHART}.symbol(); res = ${CHART}.resolution(); } catch (e) {}
      return {
        open: !!inp,
        chart_symbol: sym,
        chart_resolution: res,
        usage_remain_pct: bar ? Number(bar.getAttribute('aria-valuenow')) : null,
        generating: !!q(S.stop),
        n_user_messages: U.length,
        n_assistant_messages: A.length,
        last_answer: lastContent ? (lastContent.innerText || '').trim() : null,
        selectors_ok: {
          input: !!inp,
          send: !!q(S.send),
          new_chat: !!q(S.newChat),
          toggle: !!q(S.toggle),
          usage_bar: !!bar,
        },
      };
    })()
  `);
}

/** Count drawings on the chart, so Copilot's side effects are measurable rather than assumed. */
async function shapeCount({ _deps } = {}) {
  const { evaluate } = _resolve(_deps);
  try {
    return await evaluate(`
      (function () {
        try { return ${CHART}.getAllShapes().length; } catch (e) { return null; }
      })()
    `);
  } catch { return null; }
}

/** Open / close / toggle the Copilot panel via its toolbar button. */
export async function panel({ action = 'toggle', _deps } = {}) {
  const { evaluate, sleep } = _resolve(_deps);
  const r = await evaluate(`
    (function () {
      var btn = document.querySelector(${JSON.stringify(SEL.toggle)});
      if (!btn) return { ok: false, why: 'copilot toggle button not found' };
      var isOpen = !!document.querySelector(${JSON.stringify(SEL.input)});
      var act = ${JSON.stringify(action)};
      var performed = 'none';
      if (act === 'toggle' || (act === 'open' && !isOpen) || (act === 'close' && isOpen)) {
        btn.click();
        performed = isOpen ? 'closed' : 'opened';
      }
      return { ok: true, was_open: isOpen, performed: performed };
    })()
  `, { userGesture: true });
  if (!r.ok) throw new Error(r.why);
  await sleep(600);
  const st = await status({ _deps });
  return { success: true, ...r, open: st.open };
}

/**
 * Start a fresh Copilot conversation.
 *
 * Verifies the conversation actually cleared. The previous implementation clicked
 * copilot-menu-button, returned success, and cleared nothing — a click that silently
 * does nothing is exactly the failure this check exists to catch.
 */
export async function newChat({ _deps } = {}) {
  const { evaluate, sleep } = _resolve(_deps);

  // TradingView only renders the create-chat button while a conversation exists, so
  // "already empty" must be a no-op success — otherwise a legitimate reset fails with
  // a message pointing at the wrong cause ("is the Copilot panel open?" when it is).
  const pre = await status({ _deps });
  if (!pre.open) throw new Error('Copilot panel is not open. Use copilot_panel {action:"open"} or click AI Copilot on the chart.');
  if (pre.n_user_messages === 0 && pre.n_assistant_messages === 0) {
    return { success: true, cleared: true, already_empty: true, n_assistant_messages: 0 };
  }

  const r = await evaluate(`
    (function () {
      var b = document.querySelector(${JSON.stringify(SEL.newChat)});
      if (!b) return { ok: false, why: 'new chat button not found, but the conversation is not empty — the TradingView selector may have changed' };
      b.click();
      return { ok: true };
    })()
  `, { userGesture: true });
  if (!r.ok) throw new Error(r.why);

  for (let i = 0; i < 10; i++) {
    await sleep(400);
    const st = await status({ _deps });
    if (st.n_assistant_messages === 0 && st.n_user_messages === 0) {
      return { success: true, cleared: true, n_assistant_messages: 0 };
    }
  }
  const st = await status({ _deps });
  throw new Error(
    `new chat did not clear the conversation (still ${st.n_user_messages} user / ` +
    `${st.n_assistant_messages} assistant messages) — the TradingView selector may have changed`
  );
}

/** Click Copilot's stop control, if it is generating. */
export async function cancel({ _deps } = {}) {
  const { evaluate, sleep } = _resolve(_deps);
  const r = await evaluate(`
    (function () {
      var el = document.querySelector(${JSON.stringify(SEL.stop)});
      if (!el) return { ok: true, was_generating: false };
      var info = { tag: el.tagName, qa: el.getAttribute('data-qa-id'), aria: el.getAttribute('aria-label') };
      el.click();
      return { ok: true, was_generating: true, clicked: info };
    })()
  `, { userGesture: true });
  await sleep(500);
  const st = await status({ _deps });
  return { success: true, ...r, still_generating: st.generating };
}

/** Read the conversation currently on screen. Consumes no quota. */
export async function history({ limit = 20, _deps } = {}) {
  const { evaluate } = _resolve(_deps);
  const s = JSON.stringify(SEL);
  const out = await evaluate(`
    (function () {
      var S = ${s};
      var nodes = document.querySelectorAll(S.userMsg + ',' + S.assistantMsg);
      var msgs = [];
      for (var i = 0; i < nodes.length; i++) {
        var n = nodes[i];
        var isUser = n.matches(S.userMsg);
        var content = isUser ? n : n.querySelector(S.contentBlock);
        var reasoning = isUser ? null : n.querySelector(S.reasoningBlock);
        msgs.push({
          role: isUser ? 'user' : 'assistant',
          text: content ? (content.innerText || '').trim() : '',
          reasoning: reasoning ? (reasoning.innerText || '').trim() : null,
        });
      }
      return msgs;
    })()
  `);
  return { success: true, count: out.length, messages: out.slice(-limit) };
}

/** Put text in the composer. The textarea is React-controlled, so a plain
 *  `el.value = x` is discarded — the native setter plus an input event is required. */
async function typeQuestion(text, { _deps } = {}) {
  const { evaluate } = _resolve(_deps);
  return await evaluate(`
    (function () {
      var el = document.querySelector(${JSON.stringify(SEL.input)});
      if (!el) return { ok: false, why: 'Copilot composer not found — open the AI Copilot panel on the chart' };
      var setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set;
      setter.call(el, ${JSON.stringify(text)});
      el.dispatchEvent(new Event('input', { bubbles: true }));
      return { ok: true, length: el.value.length, maxlength: Number(el.getAttribute('maxlength')) || null };
    })()
  `, { userGesture: true });
}

async function clickSend({ _deps } = {}) {
  const { evaluate } = _resolve(_deps);
  return await evaluate(`
    (function () {
      var b = document.querySelector(${JSON.stringify(SEL.send)});
      if (!b) return { ok: false, why: 'send button not found' };
      if (b.getAttribute('aria-disabled') === 'true') return { ok: false, why: 'send button is disabled (empty composer?)' };
      b.click();
      return { ok: true };
    })()
  `, { userGesture: true });
}

/**
 * Wait for the newest assistant answer to finish.
 *
 * Two conditions are required, and the second one is load-bearing: Copilot can sit
 * for over a minute with an assistant message present but ZERO answer text while it
 * runs its own tools (measured: 68s and 38s of empty content before streaming began,
 * on two separate multi-timeframe requests). Waiting only for "text stopped changing"
 * returns an empty string, which reads exactly like "Copilot answered nothing".
 */
export async function waitForAnswer({ baselineCount, quiet_ms = 5000, timeout_ms = 180000, poll_ms = 700, _deps } = {}) {
  const { sleep } = _resolve(_deps);
  const t0 = Date.now();
  let lastText = null;
  let lastChange = Date.now();
  let appeared = false;
  const trace = [];

  // The trace is diagnostic, not a log: cap it so a small poll_ms cannot grow it
  // without bound (an unbounded push in this loop exhausted the heap once).
  const TRACE_MAX = 1000;
  let dropped = 0;

  while (Date.now() - t0 < timeout_ms) {
    await sleep(poll_ms);
    const st = await status({ _deps });
    if (trace.length < TRACE_MAX) {
      trace.push({ ms: Date.now() - t0, n: st.n_assistant_messages, len: (st.last_answer || '').length, generating: st.generating });
    } else {
      dropped++;
    }

    if (st.n_assistant_messages > baselineCount) appeared = true;
    if (!appeared) continue;

    if (st.last_answer !== lastText) { lastText = st.last_answer; lastChange = Date.now(); continue; }
    if (Date.now() - lastChange >= quiet_ms && !st.generating) {
      return { done: true, answer: st.last_answer, status: st, elapsed_ms: Date.now() - t0, trace, trace_dropped: dropped };
    }
  }
  const st = await status({ _deps });
  return { done: false, answer: st.last_answer, status: st, elapsed_ms: Date.now() - t0, trace, trace_dropped: dropped };
}

/**
 * Ask Copilot a question about the current chart.
 *
 * Copilot answers about whatever symbol and timeframe the chart is showing RIGHT NOW,
 * so the symbol is reported both at send time and at completion — if another process
 * moves the chart mid-answer, `symbol_changed` makes that visible instead of silently
 * returning an answer about the wrong instrument.
 */
export async function ask({
  question,
  new_chat = false,
  no_draw = false,
  wait = true,
  timeout_ms = 120000,
  quiet_ms = 5000,
  _deps,
} = {}) {
  if (!question || !String(question).trim()) throw new Error('question is empty');

  if (new_chat) await newChat({ _deps });

  const pre = await status({ _deps });
  if (!pre.open) throw new Error('Copilot panel is not open. Use copilot_panel {action:"open"} or click AI Copilot on the chart.');
  if (pre.generating) throw new Error('Copilot is still generating a previous answer. Use copilot_cancel or wait.');

  const prompt = no_draw ? String(question) + NO_DRAW_SUFFIX : String(question);
  const shapesBefore = await shapeCount({ _deps });

  const typed = await typeQuestion(prompt, { _deps });
  if (!typed.ok) throw new Error(typed.why);
  if (typed.maxlength && prompt.length > typed.maxlength) {
    throw new Error(`question is ${prompt.length} chars but the composer accepts at most ${typed.maxlength}`);
  }

  const sent = await clickSend({ _deps });
  if (!sent.ok) throw new Error(sent.why);

  const base = {
    success: true,
    asked_symbol: pre.chart_symbol,
    asked_resolution: pre.chart_resolution,
    usage_remain_pct_before: pre.usage_remain_pct,
    prompt_modified: no_draw,
    prompt_sent: no_draw ? prompt : undefined,
  };

  if (!wait) {
    return { ...base, waited: false, note: 'Sent without waiting. Poll copilot_status or copilot_read.' };
  }

  const r = await waitForAnswer({ baselineCount: pre.n_assistant_messages, quiet_ms, timeout_ms, _deps });
  const shapesAfter = await shapeCount({ _deps });

  return {
    ...base,
    waited: true,
    complete: r.done,
    // Not an error: the answer may simply still be streaming. Never read false as "finished".
    note: r.done ? undefined : 'Timed out waiting. Copilot may STILL be generating — the answer below can be partial. Poll copilot_read.',
    answer: r.answer,
    elapsed_ms: r.elapsed_ms,
    answered_symbol: r.status.chart_symbol,
    symbol_changed: pre.chart_symbol !== r.status.chart_symbol,
    usage_remain_pct_after: r.status.usage_remain_pct,
    // Copilot draws on the live chart unless told not to. Always report the delta.
    shapes_before: shapesBefore,
    shapes_after: shapesAfter,
    shapes_added: (shapesBefore != null && shapesAfter != null) ? shapesAfter - shapesBefore : null,
    trace: r.trace,
  };
}

/** Read the newest answer without sending anything. */
export async function read({ _deps } = {}) {
  const st = await status({ _deps });
  return {
    success: true,
    generating: st.generating,
    answer: st.last_answer,
    chart_symbol: st.chart_symbol,
    n_assistant_messages: st.n_assistant_messages,
    usage_remain_pct: st.usage_remain_pct,
  };
}
