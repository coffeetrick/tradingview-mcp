import { z } from 'zod';
import { jsonResult } from './_format.js';
import * as core from '../core/copilot.js';

export function registerCopilotTools(server) {
  server.tool('copilot_status',
    'Read TradingView AI Copilot state: panel open, current chart symbol/timeframe, remaining monthly usage %, whether it is generating, and which internal selectors still resolve. Consumes no Copilot quota.',
    {}, async () => {
      try { return jsonResult(await core.status()); }
      catch (err) { return jsonResult({ success: false, error: err.message }, true); }
    });

  server.tool('copilot_ask',
    'Ask TradingView AI Copilot about the CURRENT chart and return its answer. Copilot uses TradingView\'s own tools (SMC structure, Fibonacci, moving averages, ATR, multi-timeframe, ratings), so it sees data this MCP does not. Consumes monthly Copilot quota. NOTE: Copilot may DRAW on the live chart; shapes_added reports it, no_draw asks it not to. Deep analysis can take 60-120s.',
    {
      question: z.string().describe('Question for Copilot. It is about whatever symbol/timeframe the chart currently shows — set those first with chart_set_symbol / chart_set_timeframe.'),
      new_chat: z.boolean().optional().describe('Start a fresh conversation first (default false = keep context)'),
      no_draw: z.boolean().optional().describe('Append an instruction not to draw on the chart (default false). Reported back as prompt_modified.'),
      wait: z.boolean().optional().describe('Wait for the answer (default true). false returns immediately; poll copilot_read.'),
      timeout_ms: z.number().optional().describe('Max wait in ms (default 120000). On timeout the answer may be partial and complete=false.'),
      quiet_ms: z.number().optional().describe('How long the answer text must stay unchanged before it counts as finished (default 5000)'),
    }, async (args) => {
      try { return jsonResult(await core.ask(args)); }
      catch (err) { return jsonResult({ success: false, error: err.message }, true); }
    });

  server.tool('copilot_read',
    'Read the newest Copilot answer already on screen, plus whether it is still generating. Use after copilot_ask with wait=false, or after a timeout. Consumes no quota.',
    {}, async () => {
      try { return jsonResult(await core.read()); }
      catch (err) { return jsonResult({ success: false, error: err.message }, true); }
    });

  server.tool('copilot_history',
    'Read the current Copilot conversation (user and assistant turns). Consumes no quota.',
    {
      limit: z.number().optional().describe('Most recent N messages (default 20)'),
    }, async ({ limit }) => {
      try { return jsonResult(await core.history({ limit })); }
      catch (err) { return jsonResult({ success: false, error: err.message }, true); }
    });

  server.tool('copilot_new_chat',
    'Start a fresh Copilot conversation, clearing prior context.',
    {}, async () => {
      try { return jsonResult(await core.newChat()); }
      catch (err) { return jsonResult({ success: false, error: err.message }, true); }
    });

  server.tool('copilot_cancel',
    'Stop Copilot mid-generation.',
    {}, async () => {
      try { return jsonResult(await core.cancel()); }
      catch (err) { return jsonResult({ success: false, error: err.message }, true); }
    });

  server.tool('copilot_panel',
    'Open, close, or toggle the AI Copilot side panel on the chart.',
    {
      action: z.enum(['open', 'close', 'toggle']).describe('Action to perform'),
    }, async ({ action }) => {
      try { return jsonResult(await core.panel({ action })); }
      catch (err) { return jsonResult({ success: false, error: err.message }, true); }
    });
}
