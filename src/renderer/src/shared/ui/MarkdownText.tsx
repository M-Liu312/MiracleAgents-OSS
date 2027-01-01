import { Fragment, memo, type ReactNode } from 'react';

type MarkdownBlock =
  | { type: 'heading'; level: number; content: string }
  | { type: 'paragraph'; content: string }
  | { type: 'quote'; content: string }
  | { type: 'list'; ordered: boolean; items: string[] }
  | { type: 'table'; headers: string[]; rows: string[][] };

const HEADING_RE = /^(#{1,4})\s+(.+)$/;
const LIST_RE = /^\s*(?:[-*•]|\d+[.)])\s+(.+)$/;
const ORDERED_RE = /^\s*\d+[.)]\s+/;
const TABLE_SEPARATOR_RE = /^\s*\|?\s*:?-{2,}:?\s*(?:\|\s*:?-{2,}:?\s*)+\|?\s*$/;

function splitTableRow(line: string) {
  return line
    .trim()
    .replace(/^\|/, '')
    .replace(/\|$/, '')
    .split('|')
    .map(cell => cell.trim().replace(/\\\|/g, '|'));
}

function isTableChunk(lines: string[]) {
  return lines.length >= 2 && lines[0].includes('|') && TABLE_SEPARATOR_RE.test(lines[1]);
}

function parseProseChunk(chunk: string): MarkdownBlock | null {
  const lines = chunk.split('\n');
  const firstLine = lines[0]?.trim() ?? '';

  const headingMatch = firstLine.match(HEADING_RE);
  if (headingMatch && lines.length === 1) {
    return { type: 'heading', level: headingMatch[1].length, content: headingMatch[2].trim() };
  }

  if (isTableChunk(lines)) {
    const headers = splitTableRow(lines[0]);
    const rows = lines.slice(2)
      .filter(line => line.trim() && line.includes('|'))
      .map(splitTableRow);
    return { type: 'table', headers, rows };
  }

  if (lines.every(line => !line.trim() || line.trimStart().startsWith('>'))) {
    const content = lines
      .map(line => line.trim().replace(/^>\s?/, ''))
      .filter(Boolean)
      .join('\n');
    return content ? { type: 'quote', content } : null;
  }

  if (lines.every(line => !line.trim() || LIST_RE.test(line))) {
    const items = lines
      .filter(line => line.trim())
      .map(line => line.replace(LIST_RE, '$1').trim());
    if (items.length) {
      return { type: 'list', ordered: ORDERED_RE.test(lines.find(Boolean) ?? ''), items };
    }
  }

  return { type: 'paragraph', content: chunk.trim() };
}

function isSafeUrl(url: string) {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' || parsed.protocol === 'mailto:';
  } catch {
    return false;
  }
}

function renderInline(text: string): ReactNode[] {
  const nodes: ReactNode[] = [];
  const pattern = /(`[^`\n]+`)|(\*\*[\s\S]+?\*\*)|(\*[^*\n]+\*)|(\[[^\]\n]+\]\([^)\s]+\))/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  let sequence = 0;

  while ((match = pattern.exec(text)) !== null) {
    if (match.index > lastIndex) {
      nodes.push(text.slice(lastIndex, match.index));
    }

    const key = sequence++;
    const [token, code, bold, italic, link] = match;

    if (code) {
      nodes.push(<code key={key} className="md-inline-code">{code.slice(1, -1)}</code>);
    } else if (bold) {
      nodes.push(<strong key={key}>{renderInline(bold.slice(2, -2))}</strong>);
    } else if (italic) {
      nodes.push(<em key={key}>{renderInline(italic.slice(1, -1))}</em>);
    } else if (link) {
      const linkMatch = token.match(/^\[([^\]]+)\]\(([^)\s]+)\)$/);
      const label = linkMatch?.[1] ?? token;
      const url = linkMatch?.[2] ?? '';
      if (isSafeUrl(url)) {
        nodes.push(
          <a key={key} href={url} target="_blank" rel="noreferrer noopener">
            {label}
          </a>
        );
      } else {
        nodes.push(<Fragment key={key}>{label}</Fragment>);
      }
    } else {
      nodes.push(token);
    }

    lastIndex = match.index + token.length;
  }

  if (lastIndex < text.length) nodes.push(text.slice(lastIndex));
  return nodes;
}

function InlineContent({ content }: { content: string }) {
  const lines = content.split('\n');
  return (
    <>
      {lines.map((line, index) => (
        <Fragment key={index}>
          {index > 0 && <br />}
          {renderInline(line)}
        </Fragment>
      ))}
    </>
  );
}

const CodeBlock = memo(function CodeBlock({ source }: { source: string }) {
  const newline = source.indexOf('\n');
  const language = newline >= 0 ? source.slice(0, newline).trim() : '';
  const code = source.slice(newline + 1).replace(/\n$/, '');
  return (
    <pre className="md-code-block" data-language={language || 'text'}>
      <code>{code}</code>
    </pre>
  );
});

const ProseBlock = memo(function ProseBlock({ source }: { source: string }) {
  const block = parseProseChunk(source);
  if (!block) return null;
  if (block.type === 'heading') {
    const Tag = (`h${Math.min(4, Math.max(1, block.level))}`) as keyof JSX.IntrinsicElements;
    return <Tag><InlineContent content={block.content} /></Tag>;
  }

  if (block.type === 'quote') {
    return <blockquote><InlineContent content={block.content} /></blockquote>;
  }

  if (block.type === 'list') {
    const ListTag = block.ordered ? 'ol' : 'ul';
    return (
      <ListTag>
        {block.items.map((item, itemIndex) => (
          <li key={itemIndex}>
            <InlineContent content={item} />
          </li>
        ))}
      </ListTag>
    );
  }

  if (block.type === 'table') {
    return (
      <div className="md-table-wrap">
        <table>
          <thead>
            <tr>
              {block.headers.map((header, headerIndex) => (
                <th key={headerIndex}>
                  <InlineContent content={header} />
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {block.rows.map((row, rowIndex) => (
              <tr key={rowIndex}>
                {block.headers.map((_, cellIndex) => (
                  <td key={cellIndex}>
                    <InlineContent content={row[cellIndex] ?? ''} />
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    );
  }

  return (
    <p>
      <InlineContent content={block.content} />
    </p>
  );
});

export const MarkdownText = memo(function MarkdownText({
  content,
  className = '',
  compact = false
}: {
  content: string;
  className?: string;
  compact?: boolean;
}) {
  const classes = `markdown-body${compact ? ' compact' : ''}${className ? ` ${className}` : ''}`;
  const text = String(content ?? '').replace(/\r\n?/g, '\n').replace(/\u0000/g, '').trim();
  // 先按围栏分隔，再切正文。块以原文作为属性，流式追加只重绘有变化的块。
  const blocks: ReactNode[] = [];
  text.split(/```/).forEach((segment, index) => {
    if (index % 2 === 1) {
      blocks.push(<CodeBlock key={blocks.length} source={segment} />);
      return;
    }
    for (const chunk of segment.split(/\n{2,}/)) {
      const source = chunk.trim();
      if (source) blocks.push(<ProseBlock key={blocks.length} source={source} />);
    }
  });
  return <div className={classes}>{blocks}</div>;
});
