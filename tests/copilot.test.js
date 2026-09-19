/**
 * Unit tests for the Copilot bridge. No TradingView required — `evaluate` is mocked.
 *
 * These lock down three things that were observed to fail SILENTLY against the live
 * app on 2026-09-19, i.e. they returned a plausible success while doing nothing:
 *
 *   1. new chat clicked the wrong control and cleared nothing
 *   2. completion was declared while the answer was still empty (Copilot ran its own
 *      tools for 38-68s with an assistant message present but zero text)
 *   3. Copilot drew on the live chart and nothing reported it
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import * as copilot from '../src/core/copilot.js';

// ── Mock harness ─────────────────────────────────────────────────────────

/**
 * Fake page. `state` is what status() should report; each evaluate() call is
 * classified by the selector it mentions so we can script clicks.
 */
function mockPage(initial = {}) {
  const state = {
    open: true,
    chart_symbol: 'OANDA:USDJPY',
    chart_resolution: '5',
    usage_remain_pct: 98,
    generating: false,
    n_user_messages: 0,
    n_assistant_messages: 0,
    last_answer: null,
    shapes: 0,
    selectors_ok: { input: true, send: true, new_chat: true, toggle: true, usage_bar: true },
    ...initial,
  };
  const calls = [];
  // Classify by a marker UNIQUE to each function's source, not by selector text:
  // status() embeds the whole SEL object, so every selector string appears in it.
  const evaluate = async (expr) => {
    calls.push(expr);

    if (expr.includes('selectors_ok')) {                 // status()
      const { shapes, onNewChat, onSend, tick, ...snapshot } = state;
      if (tick) tick(state);
      return snapshot;
    }
    if (expr.includes('getAllShapes().length')) return state.shapes;
    if (expr.includes('new chat button not found')) {
      if (state.onNewChat) state.onNewChat(state);
      return { ok: true };
    }
    if (expr.includes('was_generating: true')) {         // cancel()
      if (state.generating) { state.generating = false; return { ok: true, was_generating: true, clicked: { qa: 'copilot-composer-stop' } }; }
      return { ok: true, was_generating: false };
    }
    if (expr.includes('HTMLTextAreaElement')) return { ok: true, length: 10, maxlength: 1500 };
    if (expr.includes('send button is disabled')) {      // clickSend()
      if (state.onSend) state.onSend(state);
      return { ok: true };
    }
    if (expr.includes('copilot toggle button not found')) return { ok: true, was_open: state.open, performed: 'none' };
    if (expr.includes('msgs.push')) return [];           // history()
    throw new Error('mock: unclassified evaluate:\n' + expr.slice(0, 120));
  };
  return { state, calls, _deps: { evaluate, sleep: async () => {} } };
}

// ── 1. new chat must verify, not assume ──────────────────────────────────

describe('newChat() — must verify the conversation actually cleared', () => {
  it('succeeds when the conversation really clears', async () => {
    const m = mockPage({ n_user_messages: 3, n_assistant_messages: 3 });
    m.state.onNewChat = (s) => { s.n_user_messages = 0; s.n_assistant_messages = 0; };
    const r = await copilot.newChat({ _deps: m._deps });
    assert.equal(r.success, true);
    assert.equal(r.cleared, true);
  });

  it('treats an already-empty conversation as a no-op success', async () => {
    // TradingView hides the create-chat button when there is nothing to clear, so this
    // used to fail with a message blaming the panel being closed — which it was not.
    const m = mockPage({ n_user_messages: 0, n_assistant_messages: 0 });
    const r = await copilot.newChat({ _deps: m._deps });
    assert.equal(r.success, true);
    assert.equal(r.already_empty, true);
    assert.ok(!m.calls.some(c => c.includes('new chat button not found')), 'must not click at all');
  });

  it('POSITIVE CONTROL: throws when the click clears nothing', async () => {
    const m = mockPage({ n_user_messages: 3, n_assistant_messages: 3 });
    // no onNewChat: the click does nothing, exactly like copilot-menu-button did
    await assert.rejects(
      () => copilot.newChat({ _deps: m._deps }),
      /did not clear the conversation \(still 3 user \/ 3 assistant/,
    );
  });

  it('throws when the button is missing AND there is something to clear', async () => {
    // The only case that is genuinely broken: a conversation exists but the control does not.
    const m = mockPage({ n_user_messages: 2, n_assistant_messages: 2 });
    const base = m._deps.evaluate;
    m._deps.evaluate = async (expr) =>
      expr.includes('new chat button not found')
        ? { ok: false, why: 'new chat button not found, but the conversation is not empty — the TradingView selector may have changed' }
        : base(expr);
    await assert.rejects(() => copilot.newChat({ _deps: m._deps }), /conversation is not empty/);
  });

  it('throws a message about the PANEL only when the panel is actually closed', async () => {
    const m = mockPage({ open: false });
    await assert.rejects(() => copilot.newChat({ _deps: m._deps }), /panel is not open/);
  });

  it('uses the create-chat control, not the history menu', () => {
    assert.equal(copilot.SEL.newChat, '[data-qa-id=copilot-create-chat-button]');
    assert.notEqual(copilot.SEL.newChat, copilot.SEL.historyMenu);
  });
});

// ── 2. completion detection ──────────────────────────────────────────────

describe('waitForAnswer() — an empty answer is not a finished answer', () => {
  it('POSITIVE CONTROL: does not finish while generating, even if text is stable at empty', async () => {
    // Reproduces the measured shape: assistant message appears immediately, text stays
    // empty for many polls while Copilot runs its own tools, then streams.
    // quiet_ms=1 means the "text stopped changing" half is satisfied from poll 2 on —
    // only the `generating` check can keep it going, so this isolates that check.
    const m = mockPage({ n_assistant_messages: 1, generating: true, last_answer: '' });
    let polls = 0;
    m.state.tick = (s) => {
      polls++;
      if (polls === 30) { s.last_answer = 'real answer'; s.generating = false; }
    };
    const r = await copilot.waitForAnswer({ baselineCount: 0, quiet_ms: 1, timeout_ms: 5000, poll_ms: 1, _deps: m._deps });
    assert.equal(r.done, true);
    assert.equal(r.answer, 'real answer', 'must not return the empty pre-stream text');
    assert.ok(polls >= 30, 'must have kept polling through the silent phase');
  });

  it('finishes once text is stable AND generating is false', async () => {
    const m = mockPage({ n_assistant_messages: 1, generating: false, last_answer: 'done' });
    const r = await copilot.waitForAnswer({ baselineCount: 0, quiet_ms: 1, timeout_ms: 5000, poll_ms: 1, _deps: m._deps });
    assert.equal(r.done, true);
    assert.equal(r.answer, 'done');
  });

  it('reports done=false on timeout rather than pretending to be complete', async () => {
    const m = mockPage({ n_assistant_messages: 1, generating: true, last_answer: 'partial' });
    const r = await copilot.waitForAnswer({ baselineCount: 0, quiet_ms: 1, timeout_ms: 50, poll_ms: 1, _deps: m._deps });
    assert.equal(r.done, false);
    assert.equal(r.answer, 'partial');
  });

  it('caps the diagnostic trace so a small poll_ms cannot exhaust memory', async () => {
    const m = mockPage({ n_assistant_messages: 1, generating: true, last_answer: 'x' });
    const r = await copilot.waitForAnswer({ baselineCount: 0, quiet_ms: 1, timeout_ms: 400, poll_ms: 0, _deps: m._deps });
    assert.ok(r.trace.length <= 1000, `trace grew to ${r.trace.length}`);
    if (r.trace.length === 1000) assert.ok(r.trace_dropped > 0, 'dropped count must be reported, not hidden');
  });

  it('stop selector stays scoped to copilot', () => {
    // A loose [data-qa-id*=stop] can match unrelated TradingView UI, which would pin
    // `generating` true forever and make every later ask() refuse to send.
    for (const part of copilot.SEL.stop.split(',')) {
      assert.match(part, /copilot/, `stop selector part must be copilot-scoped: ${part}`);
    }
  });
});

// ── 3. side effects and context must be reported ─────────────────────────

describe('ask() — side effects and context are reported, not assumed', () => {
  it('reports shapes added when Copilot draws on the live chart', async () => {
    const m = mockPage({ shapes: 0, n_assistant_messages: 0 });
    m.state.onSend = (s) => { s.n_assistant_messages = 1; s.last_answer = 'drew stuff'; s.shapes = 8; };
    const r = await copilot.ask({ question: 'q', quiet_ms: 1, timeout_ms: 5000, _deps: m._deps });
    assert.equal(r.shapes_before, 0);
    assert.equal(r.shapes_after, 8);
    assert.equal(r.shapes_added, 8);
  });

  it('reports symbol_changed when the chart moves mid-answer', async () => {
    // The chart is shared: the nightly TradingView data-refresh job drives it through
    // dozens of ECONOMICS symbols, so an answer can be about the wrong instrument.
    const m = mockPage({ n_assistant_messages: 0 });
    m.state.onSend = (s) => { s.n_assistant_messages = 1; s.last_answer = 'a'; s.chart_symbol = 'ECONOMICS:AEUR'; };
    const r = await copilot.ask({ question: 'q', quiet_ms: 1, timeout_ms: 5000, _deps: m._deps });
    assert.equal(r.asked_symbol, 'OANDA:USDJPY');
    assert.equal(r.answered_symbol, 'ECONOMICS:AEUR');
    assert.equal(r.symbol_changed, true);
  });

  it('flags prompt_modified and shows the text actually sent when no_draw is used', async () => {
    const m = mockPage({ n_assistant_messages: 0 });
    m.state.onSend = (s) => { s.n_assistant_messages = 1; s.last_answer = 'a'; };
    const r = await copilot.ask({ question: 'q', no_draw: true, quiet_ms: 1, timeout_ms: 5000, _deps: m._deps });
    assert.equal(r.prompt_modified, true);
    assert.match(r.prompt_sent, /Do not draw anything on the chart/);
  });

  it('does not modify the prompt by default', async () => {
    const m = mockPage({ n_assistant_messages: 0 });
    m.state.onSend = (s) => { s.n_assistant_messages = 1; s.last_answer = 'a'; };
    const r = await copilot.ask({ question: 'q', quiet_ms: 1, timeout_ms: 5000, _deps: m._deps });
    assert.equal(r.prompt_modified, false);
    assert.equal(r.prompt_sent, undefined);
  });

  it('refuses to send while a previous answer is still generating', async () => {
    const m = mockPage({ generating: true });
    await assert.rejects(() => copilot.ask({ question: 'q', _deps: m._deps }), /still generating/);
  });

  it('refuses when the panel is closed', async () => {
    const m = mockPage({ open: false });
    await assert.rejects(() => copilot.ask({ question: 'q', _deps: m._deps }), /panel is not open/);
  });

  it('rejects an empty question before consuming quota', async () => {
    const m = mockPage();
    await assert.rejects(() => copilot.ask({ question: '   ', _deps: m._deps }), /question is empty/);
    assert.equal(m.calls.length, 0, 'must not touch the page at all');
  });

  it('rejects a question longer than the composer accepts', async () => {
    const m = mockPage();
    m._deps.evaluate = async (expr) => {
      if (expr.includes('HTMLTextAreaElement')) return { ok: true, length: 2000, maxlength: 1500 };
      if (expr.includes('getAllShapes')) return 0;
      return { open: true, generating: false, n_user_messages: 0, n_assistant_messages: 0, chart_symbol: 'X', last_answer: null };
    };
    await assert.rejects(() => copilot.ask({ question: 'x'.repeat(2000), _deps: m._deps }), /at most 1500/);
  });

  it('wait=false returns without polling and says so', async () => {
    const m = mockPage();
    const r = await copilot.ask({ question: 'q', wait: false, _deps: m._deps });
    assert.equal(r.waited, false);
    assert.equal(r.complete, undefined);
    assert.match(r.note, /Poll copilot_status or copilot_read/);
  });
});

// ── 4. wiring ────────────────────────────────────────────────────────────

describe('wiring — tools must actually be registered', () => {
  const root = new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
  const server = readFileSync(join(root, 'src', 'server.js'), 'utf8');

  it('server.js imports and registers the copilot tools', () => {
    assert.match(server, /import \{ registerCopilotTools \} from '\.\/tools\/copilot\.js'/);
    assert.match(server, /registerCopilotTools\(server\)/);
  });

  it('every core function is exposed as a tool', () => {
    const tools = readFileSync(join(root, 'src', 'tools', 'copilot.js'), 'utf8');
    for (const name of ['copilot_status', 'copilot_ask', 'copilot_read', 'copilot_history',
      'copilot_new_chat', 'copilot_cancel', 'copilot_panel']) {
      assert.ok(tools.includes(`'${name}'`), `missing tool: ${name}`);
    }
  });


  it('documents that selectors_ok.new_chat is state-dependent, not a health signal', () => {
    // TradingView only renders the create-chat button while a conversation exists, so an
    // empty chat legitimately reports false. Saying so out loud keeps a future reader from
    // "fixing" a selector that is not broken.
    const src = readFileSync(join(root, 'src', 'core', 'copilot.js'), 'utf8');
    assert.match(src, /STATE-dependent/);
    assert.match(src, /health signal/);
    assert.match(src, /only renders the create-chat button while a conversation/);
  });

  it('the ask tool warns about drawing and cost, since both surprise callers', () => {
    const tools = readFileSync(join(root, 'src', 'tools', 'copilot.js'), 'utf8');
    assert.match(tools, /DRAW/i);
    assert.match(tools, /quota/i);
  });
});
