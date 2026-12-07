import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { ActiveGoal, CheckerDecision, CheckerSessionContext, CheckerVerdict, GoalControllerConfig, ThinkingLevel } from "./types.ts";
import { buildCheckerPrompt } from "./prompts.ts";
import { CHECKER_AUDIT_TOOLS_ARG, CHECKER_DISABLED_RESOURCE_ARGS } from "./checker-profile.ts";
import { normalizeCheckerModelBootstrapPaths } from "./checker-model-bootstrap.ts";

export interface CheckerRunInput {
  goal: ActiveGoal;
  context: CheckerSessionContext;
  config: GoalControllerConfig;
  cwd: string;
  model: ExtensionContext["model"];
  thinkingLevel: ThinkingLevel;
  checkerModelBootstrapPaths?: readonly string[];
  /**
   * Directory the checker's own session file is written to (`--session-dir`), so the
   * spend of every audit stays discoverable from the parent session. Undefined when
   * the parent has no session file, in which case the checker runs without one.
   */
  sessionDir?: string;
  signal?: AbortSignal;
}

export interface CheckerRunner {
  run(input: CheckerRunInput): Promise<CheckerVerdict>;
}

type ExecResult = Awaited<ReturnType<ExtensionAPI["exec"]>>;

class CheckerFailure extends Error {
  public override readonly name = "CheckerFailure";
}

type VerdictValidationCode = "not-json" | "malformed-json" | "missing-decision" | "conflicting-fields" | "insufficient-proof";

class VerdictValidationError extends Error {
  public override readonly name = "VerdictValidationError";
  /** Where a malformed verdict broke, as a line number only — never transcript text. */
  public constructor(public readonly code: VerdictValidationCode, message: string, public readonly line?: number) {
    super(message);
  }
}

// A verdict that is wrong only in how it is written, not in what it says: the checker never
// produced a usable object, so another audit is the remedy. Semantic rejections (conflicting
// fields, complete without proof) are verdicts the checker meant, and are never re-asked.
const FORMAT_FAILURE_CODES: ReadonlySet<VerdictValidationCode> = new Set(["not-json", "malformed-json", "missing-decision"]);
const MAX_VERDICT_ATTEMPTS = 2;

class InvalidVerdictFailure extends CheckerFailure {
  public constructor(message: string, public readonly retryable: boolean) {
    super(message);
  }
}

export class PiSubprocessCheckerRunner implements CheckerRunner {
  public constructor(private readonly pi: Pick<ExtensionAPI, "exec">) {}

  public async run(input: CheckerRunInput): Promise<CheckerVerdict> {
    const prompt = buildCheckerPrompt(input.goal, input.context);
    const effectiveModel = resolveModelPattern(input.config.checker.model, input.model);
    const args = checkerArgs(input, prompt, effectiveModel);
    // A failed check pauses the goal, so one badly formatted answer must not end an autonomous
    // run. Only a format failure is re-asked, once; provider, process, and stream failures,
    // and every semantic rejection, surface immediately.
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await this.attempt(input, args, effectiveModel);
      } catch (error) {
        if (!(error instanceof InvalidVerdictFailure)) throw error;
        if (error.retryable && attempt < MAX_VERDICT_ATTEMPTS && !input.signal?.aborted) continue;
        throw attempt > 1
          ? new CheckerFailure(`${error.message}\nAttempts: ${attempt} (a format-invalid verdict is re-asked once).`)
          : error;
      }
    }
  }

  private async attempt(input: CheckerRunInput, args: string[], effectiveModel: string | undefined): Promise<CheckerVerdict> {
    const startedAt = Date.now();
    let result: ExecResult;
    try {
      result = await this.pi.exec("pi", args, {
        cwd: input.cwd,
        timeout: input.config.checker.timeoutMs,
        signal: input.signal,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new CheckerFailure([
        "Goal checker subprocess could not start or complete.",
        checkerConfigSummary(input.config, effectiveModel),
        `Execution classification: ${classifyExecutionFailure(message)}`,
      ].join("\n"));
    }
    const elapsedMs = Math.max(0, Date.now() - startedAt);

    if (result.killed || result.code !== 0) {
      throw new CheckerFailure(formatCheckerSubprocessFailure(result, input.config, elapsedMs, effectiveModel));
    }

    const finalText = verdictTextFromJsonMode(result.stdout, input.config, effectiveModel);
    try {
      return parseCheckerVerdict(finalText);
    } catch (error) {
      throw new InvalidVerdictFailure([
        "Goal checker returned an invalid verdict.",
        checkerConfigSummary(input.config, effectiveModel),
        `Verdict classification: ${classifyVerdictFailure(error)}`,
      ].join("\n"), !(error instanceof VerdictValidationError) || FORMAT_FAILURE_CODES.has(error.code));
    }
  }
}

function formatCheckerSubprocessFailure(
  result: ExecResult,
  config: GoalControllerConfig,
  elapsedMs: number,
  effectiveModel: string | undefined,
): string {
  const configSummary = checkerConfigSummary(config, effectiveModel);
  const noVerdict = "No checker verdict was returned.";
  const output = outputDiagnostics(result);

  if (result.killed) {
    const reachedTimeout = elapsedMs >= Math.max(0, config.checker.timeoutMs - Math.min(1_000, Math.floor(config.checker.timeoutMs * 0.05)));
    const reason = reachedTimeout
      ? `Goal checker subprocess timed out after ${formatDuration(elapsedMs)} (configured timeout ${formatDuration(config.checker.timeoutMs)} / timeoutMs=${config.checker.timeoutMs}) and was terminated.`
      : `Goal checker subprocess was terminated after ${formatDuration(elapsedMs)} before the configured timeout elapsed (${formatDuration(config.checker.timeoutMs)} / timeoutMs=${config.checker.timeoutMs}); this usually means the host or user aborted the checker.`;
    return [reason, `Exit code: ${result.code}.`, configSummary, noVerdict, output].filter(Boolean).join("\n");
  }

  return [
    `Goal checker subprocess exited with code ${result.code} after ${formatDuration(elapsedMs)} before returning a verdict.`,
    configSummary,
    noVerdict,
    output,
  ].filter(Boolean).join("\n");
}

function outputDiagnostics(result: ExecResult): string | undefined {
  const stderr = result.stderr.trim();
  const assistant = scanJsonMode(result.stdout).finalAssistantMessage;
  const stopReason = checkerStopReason(stringProperty(assistant, "stopReason"));
  const errorMessage = stringProperty(assistant, "errorMessage");
  const parts = [
    stderr ? `Stderr classification: ${classifyExecutionFailure(stderr)}` : undefined,
    stopReason ? `Assistant stop reason: ${stopReason}.` : undefined,
    errorMessage ? `Provider classification: ${classifyProviderFailure(errorMessage)}` : undefined,
  ].filter((part): part is string => part !== undefined);
  return parts.length > 0 ? parts.join("\n") : undefined;
}

function classifyProviderFailure(message: string): string {
  if (/reverse engineering or duplicating model outputs/iu.test(message)) {
    return "The provider refused the checker request as suspected reverse engineering or duplicating model outputs.";
  }
  if (/no models match|model[^\r\n]*(?:not found|does not exist|invalid|unavailable|not supported)|model_not_found|unknown model|no such model|(?:404[^\r\n]*model|model[^\r\n]*404)/iu.test(message)) return "The requested checker model could not be resolved.";
  if (/rate.?limit|quota|\b429\b/iu.test(message)) return "The provider reported a rate-limit or quota failure.";
  if (/unauthorized|forbidden|authentication|authorization|invalid[_ -]?api[_ -]?key|incorrect api key|credentials?|\b401\b|\b403\b/iu.test(message)) {
    return "The provider reported an authentication or authorization failure.";
  }
  if (/timed?\s*out|timeout/iu.test(message)) return "The provider request timed out.";
  return "The provider returned an assistant error. Inspect local Pi logs for details.";
}

function classifyExecutionFailure(message: string): string {
  if (/reverse engineering or duplicating model outputs/iu.test(message)) {
    return "The provider refused the checker request as suspected reverse engineering or duplicating model outputs.";
  }
  if (/rate.?limit|quota|\b429\b/iu.test(message)) return "The provider reported a rate-limit or quota failure.";
  if (/failed to load extension|extension path does not exist/iu.test(message)) {
    return "A checker bootstrap extension could not be loaded.";
  }
  if (/no models match|model[^\r\n]*(?:not found|does not exist|invalid|unavailable|not supported)|model_not_found|unknown model|no such model|(?:404[^\r\n]*model|model[^\r\n]*404)/iu.test(message)) return "The requested checker model could not be resolved.";
  if (/no API key|API key not found|missing credentials?/iu.test(message)) {
    return "Checker process authentication or authorization failed.";
  }
  if (/enoent|spawn|(?:command|executable)[^\r\n]*not found/iu.test(message)) return "The checker process could not be launched.";
  if (/timed?\s*out|timeout/iu.test(message)) return "The checker process timed out.";
  if (/unauthorized|forbidden|authentication|authorization|invalid[_ -]?api[_ -]?key|incorrect api key|credentials?|\b401\b|\b403\b/iu.test(message)) {
    return "Checker process authentication or authorization failed.";
  }
  return "Checker process execution failed. Inspect local Pi logs for details.";
}

function classifyVerdictFailure(error: unknown): string {
  if (!(error instanceof VerdictValidationError)) return "The checker verdict failed schema validation.";
  if (error.code === "not-json") return "The checker response was not a JSON verdict object.";
  if (error.code === "malformed-json") {
    return `The checker verdict was malformed JSON${error.line === undefined ? "" : ` (syntax error near line ${error.line})`}.`;
  }
  if (error.code === "missing-decision") return "The checker verdict omitted a recognized decision.";
  if (error.code === "conflicting-fields") return "The checker verdict contained conflicting decision fields.";
  return "The completion verdict did not contain sufficient consistent proof.";
}

const REDACTED = "[REDACTED]";
const SECRET_KEY_PATTERN = "(?:x[_-]?)?api[_-]?key|apikey|secret|token|password|passwd|passphrase|auth[_-]?token|access[_-]?token|refresh[_-]?token|client[_-]?secret";

// Redaction is intentionally quote-agnostic: a failing bootstrap extension often
// renders provider config with Node's `util.inspect`, whose default is
// single-quoted strings (`{ apiKey: 'sk-...' }`), so both quote styles must be
// scrubbed. Auth-scheme stripping is anchored to an `authorization` header so
// ordinary prose like "basic validation failed" is not mangled.
export function redactSecrets(value: string): string {
  return value
    // Authorization headers: keep the header name and auth scheme word, drop the
    // credential (which may contain spaces, e.g. `Bearer <jwt>`).
    .replace(
      /\b((?:proxy-)?authorization\s*[:=]\s*)['"]?((?:bearer|basic|digest)\s+)?[^\r\n'"}]+/gi,
      (_match, prefix: string, scheme = "") => `${prefix}${scheme}${REDACTED}`,
    )
    // Standalone bearer tokens outside an Authorization header.
    .replace(/\b(bearer)\s+[A-Za-z0-9._~+/=-]{6,}/gi, `$1 ${REDACTED}`)
    // Quoted values may contain spaces and delimiters, so consume the whole
    // matching quoted value before handling unquoted carriers.
    .replace(
      new RegExp(`((?<![A-Za-z0-9_-])['"]?(?:${SECRET_KEY_PATTERN})['"]?\\s*[:=]\\s*)"(?:\\\\.|[^"\\\\\\r\\n])*"`, "gi"),
      (_match, prefix: string) => `${prefix}"${REDACTED}"`,
    )
    .replace(
      new RegExp(`((?<![A-Za-z0-9_-])['"]?(?:${SECRET_KEY_PATTERN})['"]?\\s*[:=]\\s*)'(?:\\\\.|[^'\\\\\\r\\n])*'`, "gi"),
      (_match, prefix: string) => `${prefix}'${REDACTED}'`,
    )
    // Truncated diagnostics can end before a quoted value closes.
    .replace(
      new RegExp(`((?<![A-Za-z0-9_-])['"]?(?:${SECRET_KEY_PATTERN})['"]?\\s*[:=]\\s*)"(?:\\\\.|[^"\\\\\\r\\n])*\\\\?$`, "gim"),
      (_match, prefix: string) => `${prefix}"${REDACTED}`,
    )
    .replace(
      new RegExp(`((?<![A-Za-z0-9_-])['"]?(?:${SECRET_KEY_PATTERN})['"]?\\s*[:=]\\s*)'(?:\\\\.|[^'\\\\\\r\\n])*\\\\?$`, "gim"),
      (_match, prefix: string) => `${prefix}'${REDACTED}`,
    )
    .replace(
      new RegExp(`((?<![A-Za-z0-9_-])['"]?(?:${SECRET_KEY_PATTERN})['"]?\\s*[:=]\\s*)([^\\s\\r\\n'"}][^\\r\\n'"}]*?)(?=\\s+[A-Za-z][\\w-]*\\s*=|,\\s*['"]?[A-Za-z][\\w-]*['"]?\\s*[:=]|[,;.]\\s+|\\s*}|$)`, "gi"),
      (_match, prefix: string) => `${prefix}${REDACTED}`,
    )
    // OpenAI-style secret keys anywhere else in the text.
    .replace(/\bsk-[A-Za-z0-9_-]{8,}/g, REDACTED);
}

function formatDuration(ms: number): string {
  if (ms >= 1_000) return `${(ms / 1_000).toFixed(1)}s`;
  return `${ms}ms`;
}

function checkerArgs(input: CheckerRunInput, prompt: string, model: string | undefined): string[] {
  const args = [
    "--mode",
    "json",
    "-p",
    // A checker run costs real money on every audit. Persist it into the parent's
    // sidecar directory so that spend is countable, falling back to no session only
    // when there is no parent session to attach it to. See sidecar.ts.
    ...(input.sessionDir ? ["--session-dir", input.sessionDir] : ["--no-session"]),
    "--tools",
    CHECKER_AUDIT_TOOLS_ARG,
    ...CHECKER_DISABLED_RESOURCE_ARGS,
  ];

  for (const extensionPath of normalizeCheckerModelBootstrapPaths(input.checkerModelBootstrapPaths)) {
    args.push("-e", extensionPath);
  }

  if (model) args.push("--model", model);

  const thinking = input.config.checker.thinking === "inherit" ? input.thinkingLevel : input.config.checker.thinking;
  args.push("--thinking", thinking);
  args.push(prompt);
  return args;
}

function resolveModelPattern(setting: string, model: ExtensionContext["model"]): string | undefined {
  if (setting !== "inherit") return setting;
  const provider = stringProperty(model, "provider");
  const id = stringProperty(model, "id");
  if (provider && id) return `${provider}/${id}`;
  return id;
}

function stringProperty(value: unknown, key: string): string | undefined {
  if (!isRecord(value)) return undefined;
  const property = value[key];
  return typeof property === "string" && property.trim().length > 0 ? property.trim() : undefined;
}

function verdictTextFromJsonMode(
  stdout: string,
  config: GoalControllerConfig,
  effectiveModel: string | undefined,
): string {
  const { textBlocks, finalAssistantMessage, violations } = scanJsonMode(stdout);
  const stopReason = checkerStopReason(stringProperty(finalAssistantMessage, "stopReason"));
  const errorMessage = stringProperty(finalAssistantMessage, "errorMessage");

  // The terminal outcome is trustworthy only once the stream satisfies the
  // verdict-path contract enforced by scanJsonMode. Violations are named by
  // kind only, never by content, so the message cannot leak transcript text.
  if (violations.length > 0) {
    throw new CheckerFailure([
      `Goal checker returned a malformed Pi JSON event stream (${describeViolations(violations)}).`,
      checkerConfigSummary(config, effectiveModel),
    ].join("\n"));
  }

  // Earlier failed attempts can remain in the stream when Pi retries. The final
  // assistant message is authoritative once retries settle.
  if (stopReason === "error" || stopReason === "aborted" || errorMessage) {
    const parts = [
      "Goal checker model failed before returning a verdict.",
      checkerConfigSummary(config, effectiveModel),
      stopReason ? `Assistant stop reason: ${stopReason}.` : undefined,
      errorMessage ? `Provider classification: ${classifyProviderFailure(errorMessage)}` : undefined,
      config.checker.model === "inherit"
        ? "The checker inherited the active session model. Configure checker.model explicitly in goal-controller.config.json if that model cannot perform checker work."
        : undefined,
    ];
    throw new CheckerFailure(parts.filter((part): part is string => part !== undefined).join("\n"));
  }

  if (finalAssistantMessage && stopReason !== "stop") {
    throw new CheckerFailure([
      "Goal checker model did not finish with a complete verdict response.",
      checkerConfigSummary(config, effectiveModel),
      `Assistant stop reason: ${stopReason ?? "missing"}.`,
    ].join("\n"));
  }

  if (finalAssistantMessage && !assistantMessageHasText(finalAssistantMessage)) {
    throw new CheckerFailure([
      "Goal checker model returned no verdict text.",
      checkerConfigSummary(config, effectiveModel),
      stopReason ? `Assistant stop reason: ${stopReason}.` : undefined,
    ].filter((part): part is string => part !== undefined).join("\n"));
  }

  // Reconstruct ordered terminal text, then prefer the last balanced JSON object
  // that is a valid verdict. This tolerates provider block-splitting and trailing
  // prose with unrelated braces without consulting earlier assistant turns.
  const finalText = textBlocks.join("");
  const candidates = jsonObjectCandidates(finalText);
  for (let index = candidates.length - 1; index >= 0; index -= 1) {
    const candidate = candidates[index];
    if (candidate !== undefined && containsCheckerVerdict(candidate)) return candidate;
  }
  if (finalText) return finalText;

  throw new CheckerFailure([
    "Goal checker Pi JSON event stream ended without an assistant message_end verdict.",
    checkerConfigSummary(config, effectiveModel),
  ].join("\n"));
}

// The checker trusts Pi's JSON stream only as far as the verdict depends on it:
// every line is a typed JSON record, the run settles exactly once with nothing
// after it, and each assistant `message_end` is a finished message whose text is
// readable. Everything else — new event types, message roles, content blocks,
// fields — is Pi's to evolve and is ignored. Deep-validating those records made
// every Pi protocol addition (0.83 `pending`, 0.84 delta-only updates, 0.87
// `system` transcript messages) fail every goal check. See
// docs/adr/20260923-validate-only-the-checker-verdict-path.md.
type ProtocolViolation =
  | "non-JSON line"
  | "untyped record"
  | "event after agent_settled"
  | "message_end without a message"
  | "assistant message_end without content array"
  | "assistant message_end without terminal stopReason"
  | "assistant message_end with non-string errorMessage"
  | "stream never reached agent_settled";

interface JsonModeScan {
  textBlocks: string[];
  finalAssistantMessage: Record<string, unknown> | undefined;
  violations: ProtocolViolation[];
}

function scanJsonMode(stdout: string): JsonModeScan {
  const textBlocks: string[] = [];
  let finalAssistantMessage: Record<string, unknown> | undefined;
  const violations: ProtocolViolation[] = [];
  let settled = false;

  for (const line of stdout.split("\n")) {
    if (!line.trim()) continue;
    const event = safeJsonParse(line);
    if (!isRecord(event)) {
      violations.push("non-JSON line");
      continue;
    }
    if (typeof event.type !== "string") {
      violations.push("untyped record");
      continue;
    }
    if (settled) {
      violations.push("event after agent_settled");
      continue;
    }
    if (event.type === "agent_settled") {
      settled = true;
      continue;
    }
    if (event.type !== "message_end") continue;

    const message = event.message;
    if (!isRecord(message) || typeof message.role !== "string") {
      violations.push("message_end without a message");
      continue;
    }
    // Only assistant messages can carry the verdict; other roles are Pi's to add.
    if (message.role !== "assistant") continue;
    const violation = assistantMessageEndViolation(message);
    if (violation) {
      violations.push(violation);
      continue;
    }

    finalAssistantMessage = message;
    textBlocks.length = 0;
    for (const block of message.content as unknown[]) {
      if (isRecord(block) && block.type === "text" && typeof block.text === "string" && block.text.trim()) {
        textBlocks.push(block.text);
      }
    }
  }

  if (!settled) violations.push("stream never reached agent_settled");
  return { textBlocks, finalAssistantMessage, violations };
}

function assistantMessageEndViolation(message: Record<string, unknown>): ProtocolViolation | undefined {
  if (!Array.isArray(message.content)) return "assistant message_end without content array";
  // A terminal message must have settled: "pending" (Pi 0.83) is only valid on
  // in-flight message_start / message_update records, which are not read here.
  if (checkerStopReason(stringProperty(message, "stopReason")) === undefined) {
    return "assistant message_end without terminal stopReason";
  }
  if (message.errorMessage !== undefined && typeof message.errorMessage !== "string") {
    return "assistant message_end with non-string errorMessage";
  }
  return undefined;
}

function describeViolations(violations: readonly ProtocolViolation[]): string {
  const counts = new Map<ProtocolViolation, number>();
  for (const violation of violations) counts.set(violation, (counts.get(violation) ?? 0) + 1);
  return [...counts].map(([violation, count]) => `${count}× ${violation}`).join(", ");
}

function assistantMessageHasText(message: Record<string, unknown>): boolean {
  const content = message.content;
  return Array.isArray(content) && content.some(
    (block) => isRecord(block) && block.type === "text" && typeof block.text === "string" && block.text.trim().length > 0,
  );
}

function checkerStopReason(value: string | undefined): "stop" | "length" | "toolUse" | "error" | "aborted" | undefined {
  if (value === "stop" || value === "length" || value === "toolUse" || value === "error" || value === "aborted") return value;
  return undefined;
}

function checkerConfigSummary(config: GoalControllerConfig, modelPattern: string | undefined): string {
  const selection = config.checker.model === "inherit"
    ? `effectiveModel=${modelPattern ?? "unresolved"}`
    : `requestedModel=${modelPattern ?? config.checker.model}`;
  return redactSecrets(`Checker config: model=${config.checker.model}, thinking=${config.checker.thinking}, timeoutMs=${config.checker.timeoutMs}, ${selection}.`);
}

export function safeCheckerFailureMessage(
  error: unknown,
  config: GoalControllerConfig,
  model: ExtensionContext["model"],
): string {
  if (error instanceof CheckerFailure) {
    return error.message.length > 4_000 ? `${error.message.slice(0, 4_000)}…` : error.message;
  }
  const modelPattern = resolveModelPattern(config.checker.model, model);
  return [
    "Goal checker failed unexpectedly. Inspect local Pi logs for details.",
    checkerConfigSummary(config, modelPattern),
  ].join("\n");
}

function jsonObjectCandidates(text: string): string[] {
  const containers: Array<{ start: number; end: number; text: string }> = [];
  for (let start = 0; start < text.length; start += 1) {
    const opening = text[start];
    if (opening !== "{" && opening !== "[") continue;
    const closings = [opening === "{" ? "}" : "]"];
    let quoted = false;
    let escaped = false;
    for (let index = start + 1; index < text.length; index += 1) {
      const char = text[index];
      if (quoted) {
        if (escaped) escaped = false;
        else if (char === "\\") escaped = true;
        else if (char === '"') quoted = false;
        continue;
      }
      if (char === '"') {
        quoted = true;
        continue;
      }
      if (char === "{") closings.push("}");
      else if (char === "[") closings.push("]");
      else if (char === "}" || char === "]") {
        if (closings.pop() !== char) break;
        if (closings.length === 0) {
          containers.push({ start, end: index, text: text.slice(start, index + 1) });
          break;
        }
      }
    }
  }

  return containers
    .filter((candidate) => candidate.text.startsWith("{"))
    .filter((candidate) => !containers.some((parent) => (
      parent.start < candidate.start
      && parent.end > candidate.end
    )))
    .map((candidate) => candidate.text);
}

function containsCheckerVerdict(text: string): boolean {
  try {
    parseCheckerVerdict(text);
    return true;
  } catch {
    return false;
  }
}

export function parseCheckerVerdict(text: string): CheckerVerdict {
  const parsed = parseVerdictJson(text);
  if (!isRecord(parsed)) throw new VerdictValidationError("not-json", `checker did not return a JSON object: ${text.slice(0, 300)}`);

  const decision = checkerDecision(parsed.decision);
  if (!decision) throw new VerdictValidationError("missing-decision", "checker verdict must include a recognized decision");
  const complete = decision === "complete";
  const blocked = decision === "blocked";
  if (parsed.complete !== undefined && parsed.complete !== complete) {
    throw new VerdictValidationError("conflicting-fields", `checker verdict decision=${decision} conflicts with complete=${String(parsed.complete)}`);
  }
  if (parsed.blocked !== undefined && parsed.blocked !== blocked) {
    throw new VerdictValidationError("conflicting-fields", `checker verdict decision=${decision} conflicts with blocked=${String(parsed.blocked)}`);
  }
  const reason = typeof parsed.reason === "string" && parsed.reason.trim().length > 0 ? parsed.reason.trim() : complete ? "Checker marked the goal complete." : "Checker did not find the goal complete.";
  const evidence = stringArray(parsed.evidence);
  const requirementVerdicts = requirements(parsed.requirements);

  if (complete) {
    assertCompleteVerdictHasEvidence(evidence, requirementVerdicts);
  }

  return {
    decision,
    complete,
    blocked,
    reason,
    nextTurnGuidance: stringArrayOrString(parsed.nextTurnGuidance),
    evidence,
    unmetRequirements: stringArray(parsed.unmetRequirements),
    requirements: requirementVerdicts,
  };
}

// Strict JSON first. Models writing a long verdict by hand sometimes leave a trailing comma
// before a closing brace or bracket; that cannot change what the verdict says, so it is the one
// slip tolerated. Anything else that fails to parse is reported as malformed, never repaired.
function parseVerdictJson(text: string): unknown {
  const body = extractJsonObject(text);
  let strictError: unknown;
  try {
    return JSON.parse(body) as unknown;
  } catch (error) {
    strictError = error;
  }
  // Without an opening brace the checker answered in prose rather than botching an object.
  if (!body.startsWith("{")) return undefined;
  const withoutTrailingCommas = stripTrailingCommas(body);
  if (withoutTrailingCommas !== body) {
    try {
      return JSON.parse(withoutTrailingCommas) as unknown;
    } catch (error) {
      strictError = error;
    }
  }
  throw new VerdictValidationError("malformed-json", "checker verdict was not valid JSON", syntaxErrorLine(strictError, withoutTrailingCommas));
}

// Deleting a comma never moves a line, so a line number found in the repaired text is also
// the line in the original.
function syntaxErrorLine(error: unknown, text: string): number | undefined {
  const position = /position (\d+)/u.exec(error instanceof Error ? error.message : "")?.[1];
  if (position === undefined) return undefined;
  return text.slice(0, Number(position)).split("\n").length;
}

function stripTrailingCommas(text: string): string {
  let out = "";
  let quoted = false;
  let escaped = false;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index] as string;
    if (quoted) {
      out += char;
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') quoted = false;
      continue;
    }
    if (char === '"') quoted = true;
    else if (char === ",") {
      let next = index + 1;
      while (next < text.length && /\s/u.test(text[next] as string)) next += 1;
      if (text[next] === "}" || text[next] === "]") continue;
    }
    out += char;
  }
  return out;
}

function extractJsonObject(text: string): string {
  const trimmed = text.trim();
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/iu.exec(trimmed)?.[1];
  return fenced?.trim() ?? trimmed;
}

function requirements(value: unknown): CheckerVerdict["requirements"] {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) throw new VerdictValidationError("insufficient-proof", "checker verdict requirements must be an array");
  const result: NonNullable<CheckerVerdict["requirements"]> = [];
  for (const item of value) {
    if (!isRecord(item)) throw new VerdictValidationError("insufficient-proof", "checker verdict contains a malformed requirement entry");
    const requirement = typeof item.requirement === "string" && item.requirement.trim() ? item.requirement : undefined;
    const status = item.status;
    if (!requirement || !isRequirementStatus(status)) {
      throw new VerdictValidationError("insufficient-proof", "checker verdict contains a malformed requirement entry");
    }
    result.push({
      requirement,
      status,
      evidence: typeof item.evidence === "string" ? item.evidence : undefined,
    });
  }
  return result.length > 0 ? result : undefined;
}

function checkerDecision(value: unknown): CheckerDecision | undefined {
  if (value === "complete" || value === "continue" || value === "waiting_for_user" || value === "blocked") return value;
  return undefined;
}

function isRequirementStatus(value: unknown): value is "satisfied" | "unsatisfied" | "unclear" | "not_applicable" {
  return value === "satisfied" || value === "unsatisfied" || value === "unclear" || value === "not_applicable";
}

function stringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const strings = value.filter((item): item is string => typeof item === "string" && item.trim().length > 0).map((item) => item.trim());
  return strings.length > 0 ? strings : undefined;
}

function stringArrayOrString(value: unknown): string | undefined {
  if (typeof value === "string") return value.trim() || undefined;
  const array = stringArray(value);
  return array?.join("\n");
}

function assertCompleteVerdictHasEvidence(
  evidence: string[] | undefined,
  requirementVerdicts: CheckerVerdict["requirements"],
): void {
  if (!evidence || evidence.length === 0) {
    throw new VerdictValidationError("insufficient-proof", "complete checker verdict must include at least one evidence item");
  }
  if (!requirementVerdicts || requirementVerdicts.length === 0) {
    throw new VerdictValidationError("insufficient-proof", "complete checker verdict must include requirement-by-requirement assessment");
  }
  const unproven = requirementVerdicts.filter((item) => item.status !== "satisfied" && item.status !== "not_applicable");
  if (unproven.length > 0) {
    throw new VerdictValidationError("insufficient-proof", `complete checker verdict has unproven requirements: ${unproven.map((item) => item.requirement).join(", ")}`);
  }
}

function safeJsonParse(value: string): unknown {
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return undefined;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
