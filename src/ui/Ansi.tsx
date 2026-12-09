import { parseAnsi } from '../core/swo/ansi';

/** Text with the firmware's ANSI colours. */
export function Colored({ text }: { text: string }) {
  if (text.indexOf('\x1b') < 0) return <>{text}</>;
  return (
    <>
      {parseAnsi(text).map((s, i) => (
        <span
          key={i}
          style={{
            color: s.fg,
            background: s.bg,
            fontWeight: s.bold ? 700 : undefined,
            opacity: s.dim ? 0.6 : undefined,
            fontStyle: s.italic ? 'italic' : undefined,
            textDecoration: s.underline ? 'underline' : undefined,
          }}
        >
          {s.text}
        </span>
      ))}
    </>
  );
}
