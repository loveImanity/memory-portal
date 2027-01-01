import {defineTool} from '@deepseek-ai/dsh-tools';
import {check, object} from '../domain.mjs';
import {
  FEEDBACK_BASES,
  MEMORY_KINDS,
  SHARE_SCOPES,
  SOURCE_TYPES,
  VERDICTS,
  parseReport,
} from '../learning/operations.mjs';

const WRITE = 'memory_portal_write';
const FEEDBACK = 'memory_portal_feedback';
const FOREGROUND_EVIDENCE = new Set(['user', 'assistant', 'tool', 'known']);

function evidenceSchema() {
  return {
    type: 'array',
    description: '1–32 selectors in this turn. Quote unique original text: direct user words, visible assistant text already emitted before this call, or completed tool input/result (ordinal starts at 1 in call order). known.ref is a successfully read cardId, not a domain, revision or batch ID.',
    items: {
      oneOf: [
        ...['user', 'assistant'].map(kind => ({
          type: 'object',
          additionalProperties: false,
          properties: {
            kind: {type: 'string', const: kind, required: true},
            quote: {type: 'string', required: true},
          },
        })),
        {
          type: 'object',
          additionalProperties: false,
          properties: {
            kind: {type: 'string', const: 'tool', required: true},
            ordinal: {type: 'integer', required: true},
            quote: {type: 'string', required: true},
          },
        },
        {
          type: 'object',
          additionalProperties: false,
          properties: {
            kind: {type: 'string', const: 'known', required: true},
            ref: {type: 'string', required: true},
          },
        },
      ],
    },
  };
}

function cardRefSchema() {
  return {
    type: 'object',
    additionalProperties: false,
    properties: {
      domain: {type: 'string', enum: ['personal', 'team'], required: true},
      cardId: {type: 'string', required: true},
    },
  };
}

const EVIDENCE_NOTE = "Use {kind:'user',quote}, {kind:'assistant',quote}, {kind:'tool',ordinal,quote}, or {kind:'known',ref}. An assistant quote establishes what was said, not truth, user adoption, or successful execution. Never cite unsent text, reasoning, or tool arguments as assistant speech. kind:'known' is supporting evidence only: use the cardId you successfully read in this turn. No owner evidence, background handles or invented confirmations.";

const WRITE_DESCRIPTION = [
  'Record foreground memory with exactly one action:',
  "- add: create a new memory. Requires shareScope ('personal' or 'shareable'), kind, title, content, applicability, sourceType, and evidence. pitfall is required only when kind is 'pitfall' and forbidden otherwise. Choose shareScope from the knowledge itself, regardless of current configuration, connectivity, or team settings; never guess a missing or invalid scope.",
  "- observe: add evidence to an existing memory using target {domain:'personal'|'team',cardId} and evidence.",
  "- link: connect existing memories using from, to, and description; both endpoints are existing card refs and must differ.",
  'Only one action is accepted per call. Feedback uses memory_portal_feedback. This tool does not accept as, arbitrary destinations, identities, timestamps, owner flags, or confirmed flags.',
  EVIDENCE_NOTE,
  'If no unique source exists, report that uncertainty; never fabricate evidence or downgrade an ambiguous selector into an invented confirmation.',
].join(' ');

const FEEDBACK_DESCRIPTION = [
  'Evaluate an existing memory in the current foreground turn.',
  "Supply target {domain:'personal'|'team',cardId}, verdict, comment, evidence, and optional basis (defaults to 'analysis').",
  'Do not pass action: this tool itself is the feedback action.',
  "verified requires basis 'execution' with an actually successful completed tool result, or basis 'user' with the user's direct original words; model analysis, an Agent summary, or the same evidence is not independent verification. refuted requires counter-evidence. basis 'user' must quote the direct original user message; basis 'execution' must cite a completed tool call.",
  EVIDENCE_NOTE,
  'If the selector is ambiguous or no unique source exists, return that uncertainty instead of guessing.',
].join(' ');

const WRITE_PARAMETERS = {
  action: {
    type: 'string',
    enum: ['add', 'observe', 'link'],
    required: true,
    description: 'Exactly one of add, observe, or link. Feedback is a separate tool.',
  },
  shareScope: {
    type: 'string',
    enum: SHARE_SCOPES,
    description: "Required for add. Choose 'personal' or 'shareable' from the knowledge itself, never from current switches, connectivity, or team configuration.",
  },
  kind: {type: 'string', enum: MEMORY_KINDS, description: "Required for add. 'pitfall' requires the pitfall object."},
  title: {type: 'string', description: 'Required for add.'},
  content: {type: 'string', description: 'Required for add. Preserve the factual original text; never rewrite an existing memory body.'},
  applicability: {type: 'string', description: 'Required for add.'},
  sourceType: {type: 'string', enum: SOURCE_TYPES, description: 'Required for add. Mark inferred knowledge with agent_inference.'},
  pitfall: {
    type: 'object',
    additionalProperties: false,
    description: "Required only for add with kind 'pitfall'; forbidden for other kinds.",
    properties: {
      symptom: {type: 'string', required: true},
      cause: {type: 'string', required: true},
      resolution: {type: 'string', required: true},
      verification: {type: 'string', required: true},
    },
  },
  evidence: evidenceSchema(),
  target: cardRefSchema(),
  from: cardRefSchema(),
  to: cardRefSchema(),
  description: {type: 'string', description: 'Required for link.'},
};

const FEEDBACK_PARAMETERS = {
  target: {...cardRefSchema(), required: true},
  verdict: {type: 'string', enum: VERDICTS, required: true},
  comment: {type: 'string', required: true},
  evidence: {...evidenceSchema(), required: true},
  basis: {
    type: 'string',
    enum: FEEDBACK_BASES,
    description: "Optional; defaults to 'analysis'. Use 'execution' only for actual completed tool outcomes and 'user' only after checking the user's direct original words.",
  },
};

function requireExistingRef(value) {
  check(object(value), 'invalid_ref');
}

function checkEvidenceSelectors(evidence) {
  if (!Array.isArray(evidence)) return;
  for (const selector of evidence) {
    check(object(selector) && FOREGROUND_EVIDENCE.has(selector.kind), 'invalid_evidence');
  }
}

/**
 * Normalize one foreground tool call into a one-operation Report. The summary is
 * always the action name, never model-supplied. F's parseReport remains the
 * authority for field shapes, limits, references, secrets, and immutable values;
 * foreground additionally forbids background strings, aliases, and feedback actions.
 */
export function parseActive(name, args) {
  check(name === WRITE || name === FEEDBACK, 'invalid_shape');
  check(object(args), 'invalid_shape');

  let candidate;
  let action;
  if (name === FEEDBACK) {
    check(!Object.hasOwn(args, 'action'), 'invalid_shape');
    action = 'feedback';
    candidate = {action, ...args};
    requireExistingRef(args.target);
    checkEvidenceSelectors(args.evidence);
  } else {
    action = args.action;
    check(action === 'add' || action === 'observe' || action === 'link', 'invalid_shape');
    check(!Object.hasOwn(args, 'as'), 'invalid_shape');
    if (action === 'observe') requireExistingRef(args.target);
    if (action === 'link') {
      requireExistingRef(args.from);
      requireExistingRef(args.to);
    } else {
      checkEvidenceSelectors(args.evidence);
    }
    candidate = args;
  }

  return parseReport({operations: [candidate], summary: action});
}

function makeDefinition(name, description, parameters, run) {
  return defineTool({
    name,
    description,
    parameters,
    output: {
      schema: {type: 'string'},
      render: (_args, value) => [{type: 'text', text: value}],
    },
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      const value = await run(name, args, exec);
      if (typeof value !== 'string') throw new TypeError(`${name} run must return a string`);
      return value;
    },
  });
}

/**
 * Build the two foreground tools. Execution belongs to the supplied run; errors
 * (including F's restricted source hints) pass through unchanged, and output is
 * always a single plain-text string rather than structured internal state.
 */
export function activeDefinitions(run) {
  if (typeof run !== 'function') throw new TypeError('activeDefinitions requires a run function');
  return [
    makeDefinition(FEEDBACK, FEEDBACK_DESCRIPTION, FEEDBACK_PARAMETERS, run),
    makeDefinition(WRITE, WRITE_DESCRIPTION, WRITE_PARAMETERS, run),
  ];
}
