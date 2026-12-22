import { Fragment, type ReactNode } from "react";
import { slackToSegments } from "@/lib/slackText";

/** Render Slack mrkdwn (mentions, emoji, *bold*, _italic_, ~strike~, `code`,
 * links) as it reads in Slack, instead of showing the raw markup (#159, #529). */
export function SlackText({ text, names }: { text: string; names?: Record<string, string> }) {
  return (
    <>
      {slackToSegments(text, names).map((s, i) => {
        let node: ReactNode = s.text;
        if (s.code) node = <code className="rounded bg-muted px-1 py-0.5 font-mono text-[0.85em]">{node}</code>;
        if (s.strike) node = <del>{node}</del>;
        if (s.italic) node = <em>{node}</em>;
        if (s.bold) node = <strong className="font-semibold">{node}</strong>;
        // href is only ever http(s)/mailto (see slackText.ts).
        if (s.href)
          node = (
            <a href={s.href} target="_blank" rel="noopener noreferrer" className="text-primary underline underline-offset-2 break-words">
              {node}
            </a>
          );
        return <Fragment key={i}>{node}</Fragment>;
      })}
    </>
  );
}
