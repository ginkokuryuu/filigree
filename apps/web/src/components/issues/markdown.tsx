// Markdown in descriptions and comments (layout spec §5). Other members write it and, from Phase 3, coding
// agents, so it is rendered as untrusted text: react-markdown builds React elements from the syntax tree and
// never injects HTML, raw HTML in the source shows as the text it is (no `rehype-raw`), and a link keeps its
// target only when that is an absolute http, https or mailto URL, or a place in the same document (a
// footnote). An image shows inline only from this deployment's attachment route; another host's image is a
// link to it, so no image request tells a third party who read the issue, or when. A reference to an
// attachment (a file URL of this deployment) shows as the file it points at when a `FileContext` says what
// that is, and as "File removed" when it no longer shows; without a context it stays a plain image or link.
//
// A mention is the token `@[Name](userId)` (@filigree/domain), which markdown would read as a link. The
// tokens are taken out before markdown parses the text, each replaced by a placeholder of private-use
// characters, and come back as `@Name` spans; inside code they come back as the token, as written. So a
// mention never reaches link parsing or the link allowlist.
import { mentionedUserIds, mentionPattern, type Member } from "@filigree/domain";
import { observer } from "mobx-react-lite";
import { FileText } from "lucide-react";
import { createContext, useContext, useMemo, type ContextType, type ReactElement, type ReactNode } from "react";
import renderMarkdown, { type Components, type UrlTransform } from "react-markdown";
import remarkGfm from "remark-gfm";
import { FileContext } from "@/components/issues/file-context";
import { fileUrl, formatBytes, openOnClick, parseFileUrl } from "@/components/issues/file-references";
import { cn } from "@/lib/utils";

/** The link targets kept: absolute http, https and mailto URLs, and a fragment of this document (footnotes). */
const ALLOWED_HREF = /^(?:(?:https?|mailto):|#[\w-]+$)/i;
/** The image sources kept: an attachment of this deployment, shown inline, or an absolute http(s) URL, shown as a link. */
const ATTACHMENT_SRC = /^\/api\/w\/[^/?#]+\/files\/[^/?#]+$/;
const WEB_URL = /^https?:/i;

export const allowedUrl: UrlTransform = (url, key) => {
  if (key === "src") return ATTACHMENT_SRC.test(url) || WEB_URL.test(url) ? url : null;
  return ALLOWED_HREF.test(url) || parseFileUrl(url) !== null ? url : null;
};

// A mention's placeholder: OPEN, its index in the body's token list, CLOSE.
const OPEN = "";
const CLOSE = "";
const PLACEHOLDER = /(\d+)/g;

interface Token {
  /** As written: `@[Name](userId)`. */
  raw: string;
  name: string;
  userId: string;
}

/** `source` with each mention token replaced by its placeholder, and the tokens in order. */
function takeMentions(source: string): { text: string; tokens: Token[] } {
  const tokens: Token[] = [];
  // Private-use characters typed into the source would read as placeholders; they carry nothing.
  const text = source.replace(/[]/g, "").replace(mentionPattern(), (raw, name: string, userId: string) => {
    tokens.push({ raw, name, userId });
    return `${OPEN}${tokens.length - 1}${CLOSE}`;
  });
  return { text, tokens };
}

/**
 * Set inside a link: an image there (`[![alt](src)](href)`) renders without an anchor of its own, since an
 * `<a>` inside an `<a>` is invalid HTML and the browser splits it. The outer link is the one kept.
 */
const InsideLink = createContext(false);

/** An mdast node, as far as this file reads one. */
interface MdNode {
  type: string;
  value?: string;
  url?: string;
  title?: string | null;
  alt?: string | null;
  children?: MdNode[];
  data?: Record<string, unknown>;
}

/**
 * The remark plugin that turns placeholders back: in text, into mention spans showing `@` and the member's
 * name (`names`, else the token's own); anywhere else (code, a link's target), into the token as written.
 */
function remarkMentions(options: { tokens: Token[]; names: Record<string, string> }) {
  const { tokens, names } = options;
  const restore = (s: string) => s.replace(PLACEHOLDER, (whole, i: string) => tokens[Number(i)]?.raw ?? whole);
  const mention = (token: Token): MdNode => ({
    type: "mention",
    data: {
      hName: "span",
      hProperties: { className: ["mention"], dataMention: "" },
      hChildren: [{ type: "text", value: `@${names[token.userId] ?? (token.name.trim() || "someone")}` }],
    },
  });
  /** A text node's value split around its placeholders. */
  const split = (value: string): MdNode[] => {
    const out: MdNode[] = [];
    let last = 0;
    for (const m of value.matchAll(PLACEHOLDER)) {
      const token = tokens[Number(m[1])];
      if (token === undefined) continue;
      if (m.index > last) out.push({ type: "text", value: value.slice(last, m.index) });
      out.push(mention(token));
      last = m.index + m[0].length;
    }
    if (last < value.length) out.push({ type: "text", value: value.slice(last) });
    return out;
  };
  const walk = (node: MdNode): void => {
    if (node.type !== "text" && typeof node.value === "string") node.value = restore(node.value);
    if (typeof node.url === "string") node.url = restore(node.url);
    if (typeof node.title === "string") node.title = restore(node.title);
    if (typeof node.alt === "string") node.alt = restore(node.alt);
    if (node.children === undefined) return;
    node.children = node.children.flatMap((child) => {
      if (child.type === "text" && child.value?.includes(OPEN)) return split(child.value);
      walk(child);
      return [child];
    });
  };
  return (tree: MdNode) => {
    if (tokens.length > 0) walk(tree);
  };
}

/**
 * An attachment reference, shown as what the attachment is now: an image, a video, or a file chip, or "File
 * removed" when the store no longer shows it. Observed, so a removal changes it at once.
 */
const FileEmbed = observer(function FileEmbed({
  resolver,
  workspaceId,
  attachmentId,
  label,
}: {
  resolver: NonNullable<ContextType<typeof FileContext>>;
  workspaceId: string;
  attachmentId: string;
  label: ReactNode;
}) {
  const insideLink = useContext(InsideLink);
  const file = resolver.fileOf(workspaceId, attachmentId);
  if (file === undefined) {
    if (resolver.arriving(workspaceId, attachmentId)) {
      return <span className="file-missing">Loading file…</span>;
    }
    return (
      <span className="file-missing" title={typeof label === "string" ? label : undefined}>
        File removed
      </span>
    );
  }
  const url = fileUrl(workspaceId, attachmentId);
  const onClick = openOnClick(() => resolver.open(attachmentId));
  if (file.contentType.startsWith("video/")) {
    return <video src={url} controls preload="metadata" className="max-h-60 max-w-full" />;
  }
  if (file.contentType.startsWith("image/")) {
    const image = <img src={url} alt={file.name} loading="lazy" referrerPolicy="no-referrer" className="max-h-80" />;
    if (insideLink) return image;
    return (
      <a href={url} target="_blank" rel="noopener" onClick={onClick}>
        {image}
      </a>
    );
  }
  if (insideLink) {
    return (
      <span className="file-chip">
        <FileText aria-hidden className="size-4 shrink-0" />
        <span>{file.name}</span>
        <span className="text-ink-2 tabular-nums">{formatBytes(file.size)}</span>
      </span>
    );
  }
  return (
    <a href={url} onClick={onClick} className="file-chip">
      <FileText aria-hidden className="size-4 shrink-0" />
      <span>{file.name}</span>
      <span className="text-ink-2 tabular-nums">{formatBytes(file.size)}</span>
    </a>
  );
});

/** A reference with a context; without one (static renders) the caller keeps the plain element. */
function FileRef({ url, label, plain }: { url: string; label: ReactNode; plain: ReactNode }) {
  const resolver = useContext(FileContext);
  const ref = parseFileUrl(url);
  if (resolver === null || ref === null) return plain;
  return <FileEmbed resolver={resolver} workspaceId={ref.workspaceId} attachmentId={ref.attachmentId} label={label} />;
}

const components: Components = {
  // A link whose target the allowlist dropped is its text alone. Web links open in a new tab.
  a: ({ href, title, children }) => {
    if (typeof href !== "string" || href === "") return <span>{children}</span>;
    const web = WEB_URL.test(href);
    const link = (
      <a href={href} title={title} {...(web ? { target: "_blank", rel: "noopener noreferrer nofollow" } : {})}>
        <InsideLink.Provider value>{children}</InsideLink.Provider>
      </a>
    );
    return web ? link : <FileRef url={href} label={children} plain={link} />;
  },
  img: function Image({ src, alt, title }) {
    const insideLink = useContext(InsideLink);
    if (typeof src !== "string" || src === "") return <span>{alt}</span>;
    if (WEB_URL.test(src)) {
      if (insideLink) return <span title={title}>Image: {alt || src}</span>;
      return (
        <a href={src} title={title} target="_blank" rel="noopener noreferrer nofollow">
          Image: {alt || src}
        </a>
      );
    }
    const image = <img src={src} title={title} alt={alt ?? ""} loading="lazy" referrerPolicy="no-referrer" />;
    return <FileRef url={src} label={alt} plain={image} />;
  },
};

/** How many parsed texts `markdownTree` keeps. */
export const MARKDOWN_CACHE_SIZE = 64;

/** The parsed texts, least recently used first (a `Map` iterates in insertion order). */
const trees = new Map<string, ReactElement>();

/**
 * `source` parsed and turned into React elements, with mentions shown under `namesKey` (the JSON of the mentioned
 * members' names): from a cache of the last `MARKDOWN_CACHE_SIZE` texts. Parsing is most of an issue page's
 * render on a page change (remark, GFM and the HTML tree: about 0.9 ms traced, perf-headroom), and the same
 * description, or comment, is shown again and again (back and forth between a list and an issue, the Inbox's pane).
 * Elements are immutable descriptions, so one tree can be rendered in any number of places; what depends on where it
 * is shown (an attachment reference's file, through `FileContext`) is read when it renders.
 */
export function markdownTree(source: string, namesKey: string): ReactElement {
  const key = `${namesKey}\u0000${source}`;
  const cached = trees.get(key);
  if (cached !== undefined) {
    trees.delete(key);
    trees.set(key, cached);
    return cached;
  }
  const { text, tokens } = takeMentions(source);
  const names = JSON.parse(namesKey) as Record<string, string>;
  const tree = renderMarkdown({ children: text, remarkPlugins: [remarkGfm, [remarkMentions, { tokens, names }]], urlTransform: allowedUrl, components });
  trees.set(key, tree);
  if (trees.size > MARKDOWN_CACHE_SIZE) trees.delete(trees.keys().next().value!);
  return tree;
}

/**
 * `source` rendered as markdown in the `markdown` style. `members` names the people it mentions; observed,
 * so a rename shows at once.
 */
export const Markdown = observer(function Markdown({
  source,
  members,
  className,
}: {
  source: string;
  members?: ReadonlyMap<string, Member>;
  className?: string;
}) {
  const names: Record<string, string> = {};
  for (const id of mentionedUserIds(source)) {
    const name = members?.get(id)?.name;
    if (name !== undefined) names[id] = name;
  }
  const namesKey = JSON.stringify(names);
  // The same elements (so React skips the parse) until the text, or a mentioned member's name, changes; parsed
  // once for every mount that shows the same text.
  const rendered = useMemo(() => markdownTree(source, namesKey), [source, namesKey]);
  return <div className={cn("markdown", className)}>{rendered}</div>;
});
