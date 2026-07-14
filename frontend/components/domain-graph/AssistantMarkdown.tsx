import { Fragment, ReactNode } from "react";

/**
 * Minimal, dependency-free renderer for the light markdown the copilot LLM
 * produces (bold spans, bullet/numbered lists, paragraphs). ChatBubble's raw
 * `children` prop has no markdown awareness, so assistant text was showing
 * literal `**` / `- ` characters instead of formatting. Deliberately narrow —
 * only the subset the assistant prompt actually asks for, not a general
 * markdown/CommonMark implementation.
 *
 * Groups CONSECUTIVE lines of the same kind (paragraph / bullet / numbered),
 * rather than requiring an entire blank-line-delimited block to be uniform —
 * real LLM output routinely mixes a lead-in sentence directly followed by a
 * bullet list with no blank line in between (e.g. "...these factors:\n- Foo"),
 * which a whole-block classifier misses entirely.
 */
type Group = { kind: "paragraph" | "bullet" | "numbered"; lines: string[] };

const BULLET_RE = /^[-*]\s+/;
const NUMBERED_RE = /^\d+[.)]\s+/;

function groupLines(text: string): Group[] {
  const groups: Group[] = [];
  for (const rawLine of text.split("\n")) {
    const line = rawLine.trim();
    if (line.length === 0) {
      continue; // blank lines are separators only, never rendered as their own group
    }
    const kind: Group["kind"] = BULLET_RE.test(line) ? "bullet" : NUMBERED_RE.test(line) ? "numbered" : "paragraph";
    const content = kind === "bullet" ? line.replace(BULLET_RE, "") : kind === "numbered" ? line.replace(NUMBERED_RE, "") : line;
    const last = groups[groups.length - 1];
    if (last && last.kind === kind) {
      last.lines.push(content);
    } else {
      groups.push({ kind, lines: [content] });
    }
  }
  return groups;
}

export function AssistantMarkdown({ text }: { text: string }) {
  const groups = groupLines(text);
  return (
    <>
      {groups.map((group, i) => (
        <Fragment key={i}>{renderGroup(group, i)}</Fragment>
      ))}
    </>
  );
}

function renderGroup(group: Group, groupIndex: number): ReactNode {
  if (group.kind === "bullet") {
    return (
      <ul style={{ margin: "4px 0", paddingLeft: 18 }}>
        {group.lines.map((line, i) => (
          <li key={i} style={{ marginBottom: 2 }}>
            {renderInline(line)}
          </li>
        ))}
      </ul>
    );
  }

  if (group.kind === "numbered") {
    return (
      <ol style={{ margin: "4px 0", paddingLeft: 18 }}>
        {group.lines.map((line, i) => (
          <li key={i} style={{ marginBottom: 2 }}>
            {renderInline(line)}
          </li>
        ))}
      </ol>
    );
  }

  return (
    <p style={{ margin: groupIndex === 0 ? "0 0 4px" : "8px 0 4px" }}>
      {group.lines.map((line, i) => (
        <Fragment key={i}>
          {i > 0 && <br />}
          {renderInline(line)}
        </Fragment>
      ))}
    </p>
  );
}

function renderInline(text: string): ReactNode {
  const parts = text.split(/(\*\*[^*]+\*\*)/g).filter((p) => p.length > 0);
  return parts.map((part, i) => {
    if (part.startsWith("**") && part.endsWith("**") && part.length > 4) {
      return <strong key={i}>{part.slice(2, -2)}</strong>;
    }
    return <Fragment key={i}>{part}</Fragment>;
  });
}
