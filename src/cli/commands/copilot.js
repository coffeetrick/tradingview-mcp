import { register } from '../router.js';
import * as core from '../../core/copilot.js';

register('copilot', {
  description: 'TradingView AI Copilot — ask about the current chart',
  subcommands: new Map([
    ['status', {
      description: 'Panel state, chart symbol, remaining monthly usage % (no quota cost)',
      handler: () => core.status(),
    }],
    ['ask', {
      description: 'Ask Copilot about the current chart (consumes monthly quota; may take 60-120s)',
      options: {
        question: { type: 'string', short: 'q', description: 'Question to ask' },
        'new-chat': { type: 'boolean', description: 'Start a fresh conversation first' },
        'no-draw': { type: 'boolean', description: 'Ask Copilot not to draw on the chart' },
        'no-wait': { type: 'boolean', description: 'Send and return immediately; poll with "copilot read"' },
        timeout: { type: 'string', description: 'Max wait in ms (default 120000)' },
      },
      handler: (opts, positionals) => core.ask({
        question: opts.question || positionals.join(' '),
        new_chat: !!opts['new-chat'],
        no_draw: !!opts['no-draw'],
        wait: !opts['no-wait'],
        timeout_ms: opts.timeout ? Number(opts.timeout) : undefined,
      }),
    }],
    ['read', {
      description: 'Read the newest answer already on screen (no quota cost)',
      handler: () => core.read(),
    }],
    ['history', {
      description: 'Read the current conversation (no quota cost)',
      options: { limit: { type: 'string', description: 'Most recent N messages (default 20)' } },
      handler: (opts) => core.history({ limit: opts.limit ? Number(opts.limit) : undefined }),
    }],
    ['new', {
      description: 'Start a fresh conversation (verifies it actually cleared)',
      handler: () => core.newChat(),
    }],
    ['cancel', {
      description: 'Stop Copilot mid-generation',
      handler: () => core.cancel(),
    }],
    ['panel', {
      description: 'Open / close / toggle the Copilot side panel',
      options: { action: { type: 'string', short: 'a', description: 'open | close | toggle (default toggle)' } },
      handler: (opts) => core.panel({ action: opts.action || 'toggle' }),
    }],
  ]),
});
