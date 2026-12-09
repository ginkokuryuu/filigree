/** Fixed vocabulary so generated titles and text look like real tracker content for FTS5. */
export const WORDS: readonly string[] = (
  "account action activity adapter admin alert algorithm alias analytics api app archive array assignee async " +
  "audit auth authentication authorization avatar backlog backend backup banner batch billing binding blocker " +
  "board bootstrap branch breadcrumb browser bucket buffer build bundle button cache calendar callback cancel " +
  "capacity card cascade change channel chart checkbox checkout client clipboard cluster codec column command " +
  "comment commit component config connection console constraint container content context cookie counter " +
  "coverage crash credential cron cursor dashboard database dataset deadline debounce debug default dependency " +
  "deploy deprecate description design desktop dialog diff directory disk dispatch dropdown duplicate edge editor " +
  "email embed emoji encoding endpoint engine entity environment epic error event export extension fallback " +
  "feature feed field filter firewall flag flaky flow focus footer fork form format fragment frontend gateway " +
  "generator gesture graph grid handler hash header health heading hook hotfix hover icon identity image import " +
  "incident index inbox input install integration interface invite issue iterate job join journal key keyboard " +
  "label latency layout lazy leak library limit link list loader lock locale log login logout loop mapping " +
  "markdown member memory menu merge message metadata metric migration milestone mobile modal module monitor " +
  "mutation namespace navigation network notification null object offline onboarding option orchestrator " +
  "overflow package pagination parser password patch payload payment performance permission pipeline plugin " +
  "pointer policy popover preview priority profile project promise provider proxy query queue quota rate " +
  "reducer refactor registry regression release render replica report repository request resolver response " +
  "restore retry revert review role rollback router routing runtime sandbox scheduler schema scroll search " +
  "secret selector serializer server session settings sidebar signature snapshot socket sorting spinner " +
  "sprint stacktrace state storage stream string subscription summary support swagger sync table tag task " +
  "template tenant theme thread throttle timeout timestamp toast token toolbar tooltip trace transaction " +
  "transform trigger typo upgrade upload user validation variable version viewport webhook widget window " +
  "worker workflow workspace wrapper"
).split(" ");

export const VERBS: readonly string[] = [
  "fix", "add", "remove", "update", "refactor", "investigate", "improve", "support", "handle", "document",
  "migrate", "optimize", "simplify", "rename", "validate", "implement", "debug", "extend", "replace", "reduce",
];

export const CONNECTORS: readonly string[] = [
  "when", "after", "before", "during", "for", "in", "on", "with", "without", "across",
];
