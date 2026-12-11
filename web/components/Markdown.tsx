import { Fragment, type ReactNode } from "react";
import { CopyButton, InlineCode } from "./Copy";
import { AgentImage, AgentMedia, IMAGE_PATH, ImagePathPreview } from "./AgentImage";
import { usePrefs } from "../hooks";

/**
 * Small, safe Markdown renderer for agent replies: fenced code, headings, lists, quotes, inline
 * code, bold, italics, and links. It builds React nodes and never injects HTML.
 */
export function Markdown({ text }: { text: string }) {
  const [{ linksNewTab }] = usePrefs();
  const inline = (t: string) => inlineNodes(t, linksNewTab);
  const blocks: ReactNode[] = [];
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  let i = 0;
  let key = 0;
  while (i < lines.length) {
    const line = lines[i];
    const fence = line.match(/^\s*```(\S*)/);
    if (fence) {
      const code: string[] = [];
      i += 1;
      while (i < lines.length && !/^\s*```/.test(lines[i])) code.push(lines[i++]);
      i += 1;
      const body = code.join("\n");
      blocks.push(
        <div key={key++} className="code-wrap">
          {fence[1] ? <span className="code-lang">{fence[1]}</span> : null}
          <CopyButton text={body} />
          <pre className="code">
            <code>{body}</code>
          </pre>
        </div>,
      );
      continue;
    }
    const heading = line.match(/^(#{1,6})\s+(.*)$/);
    if (heading) {
      const level = Math.min(heading[1].length + 2, 6);
      const Tag = `h${level}` as "h3";
      blocks.push(<Tag key={key++}>{inline(heading[2])}</Tag>);
      i += 1;
      continue;
    }
    if (/^\s*([-*+]|\d+[.)])\s+/.test(line)) {
      const ordered = /^\s*\d+[.)]/.test(line);
      const items: string[] = [];
      while (i < lines.length && /^\s*([-*+]|\d+[.)])\s+/.test(lines[i])) {
        items.push(lines[i].replace(/^\s*([-*+]|\d+[.)])\s+/, ""));
        i += 1;
      }
      const List = ordered ? "ol" : "ul";
      blocks.push(
        <List key={key++}>
          {items.map((item, n) => (
            <li key={n}>{inline(item)}</li>
          ))}
        </List>,
      );
      continue;
    }
    if (/^\s*>/.test(line)) {
      const quote: string[] = [];
      while (i < lines.length && /^\s*>/.test(lines[i])) quote.push(lines[i++].replace(/^\s*>\s?/, ""));
      blocks.push(<blockquote key={key++}>{inline(quote.join(" "))}</blockquote>);
      continue;
    }
    if (/^\s*\|.*\|\s*$/.test(line) && i + 1 < lines.length && /^\s*\|[\s:|-]+\|\s*$/.test(lines[i + 1])) {
      const cells = (row: string) => row.trim().replace(/^\||\|$/g, "").split("|").map((c) => c.trim());
      const head = cells(line);
      i += 2;
      const body: string[][] = [];
      while (i < lines.length && /^\s*\|.*\|\s*$/.test(lines[i])) body.push(cells(lines[i++]));
      blocks.push(
        <table key={key++}>
          <thead>
            <tr>
              {head.map((c, n) => (
                <th key={n}>{inline(c)}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {body.map((row, r) => (
              <tr key={r}>
                {row.map((c, n) => (
                  <td key={n}>{inline(c)}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>,
      );
      continue;
    }
    if (!line.trim()) {
      i += 1;
      continue;
    }
    const para: string[] = [];
    while (i < lines.length && lines[i].trim() && !/^\s*(```|#{1,6}\s|[-*+]\s|\d+[.)]\s|>)/.test(lines[i])) para.push(lines[i++]);
    blocks.push(
      <p key={key++}>
        {para.map((p, n) => (
          <Fragment key={n}>
            {n > 0 ? <br /> : null}
            {inline(p)}
          </Fragment>
        ))}
      </p>,
    );
  }
  return <div className="md">{blocks}</div>;
}

/** URL characters (ASCII only, so Korean right after a URL is not part of it). */
const URL_CHARS = "[A-Za-z0-9\\-._~:/?#\\[\\]@!$&'*+,;=%()]";
const BARE_URL = new RegExp(`https?:\\/\\/${URL_CHARS}+`, "g");

/** Drops sentence punctuation and an unmatched closing parenthesis from the end of a bare URL. */
export function trimUrl(url: string): string {
  let u = url.replace(/[.,;:!?'"]+$/, "");
  while (u.endsWith(")") && (u.match(/\(/g) ?? []).length < (u.match(/\)/g) ?? []).length) u = u.slice(0, -1).replace(/[.,;:!?'"]+$/, "");
  return u;
}

const linkProps = (newTab: boolean) => (newTab ? { target: "_blank", rel: "noreferrer noopener" } : { rel: "noreferrer" });

/** Plain text with its URLs as links (user messages). */
export function Linkify({ text }: { text: string }) {
  const [{ linksNewTab }] = usePrefs();
  const out: ReactNode[] = [];
  let last = 0;
  let key = 0;
  for (const m of text.matchAll(BARE_URL)) {
    const url = trimUrl(m[0]);
    if (m.index! > last) out.push(text.slice(last, m.index));
    out.push(
      <a key={key++} href={url} {...linkProps(linksNewTab)}>
        {url}
      </a>,
    );
    last = m.index! + url.length;
  }
  if (last < text.length) out.push(text.slice(last));
  return <>{out}</>;
}

function inlineNodes(text: string, newTab: boolean): ReactNode[] {
  const target = linkProps(newTab);
  const out: ReactNode[] = [];
  const pattern = new RegExp(
    `(\`[^\`]+\`)|(\\*\\*[^*]+\\*\\*)|(\\[[^\\]]+\\]\\(((?:https?:\\/\\/|#\\/)[^)\\s]+)\\))|(https?:\\/\\/${URL_CHARS}+)|(\\*[^*\\s][^*]*\\*)|(!\\[([^\\]]*)\\]\\((<[^>]+>|[^)\\s]+)(?:\\s+"[^"]*")?\\))|(\\[([^\\]]+)\\]\\((<[^>]+>|(?!https?:)[^)\\s]+\\.(?:webm|mp4|m4v|mov|png|jpe?g|gif|webp))\\))`,
    "g",
  );
  let last = 0;
  let match: RegExpExecArray | null;
  let key = 0;
  while ((match = pattern.exec(text))) {
    if (match.index > last) out.push(text.slice(last, match.index));
    const token = match[0];
    const code = match[1] ? token.slice(1, -1) : "";
    // A URL in backticks is still a link people want to open.
    if (match[1] && /^https?:\/\/\S+$/.test(code))
      out.push(
        <a key={key++} href={code} {...target}>
          <code>{code}</code>
        </a>,
      );
    else if (match[1] && (IMAGE_PATH.test(code) || /\.(webm|mp4|m4v|mov)$/i.test(code)))
      out.push(
        <Fragment key={key++}>
          <InlineCode text={code} />
          <ImagePathPreview path={code} />
        </Fragment>,
      );
    else if (match[1]) out.push(<InlineCode key={key++} text={code} />);
    else if (match[2]) out.push(<strong key={key++}>{token.slice(2, -2)}</strong>);
    else if (match[3]) {
      const label = token.slice(1, token.indexOf("]("));
      const internal = match[4].startsWith("#/");
      out.push(
        <a key={key++} href={match[4]} {...(internal ? {} : target)} className={internal ? (match[4].includes("?new") ? "md-link-new" : "md-link-internal") : undefined}>
          {label}
        </a>,
      );
    } else if (match[5]) {
      const url = trimUrl(token);
      out.push(
        <a key={key++} href={url} {...target}>
          {url}
        </a>,
      );
      last = match.index + url.length;
      pattern.lastIndex = last;
      continue;
    }
    else if (match[6]) out.push(<em key={key++}>{token.slice(1, -1)}</em>);
    else if (match[7]) out.push(<AgentImage key={key++} src={match[9]} alt={match[8]} />);
    else if (match[10]) out.push(<AgentMedia key={key++} src={match[12]} label={match[11]} />);
    last = match.index + token.length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}
