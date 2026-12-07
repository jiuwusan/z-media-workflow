import Link from 'next/link';

export function Brand() {
  return (
    <Link className="brand" href="/">
      <span className="brand-mark" aria-hidden="true" />
      <span>媒体工作流</span>
    </Link>
  );
}

const symbols = {
  home: '⌂', rss: '◔', download: '↓', settings: '⚙', health: '≋',
  tasks: '☷', search: '⌕', naming: '✎', notifications: '◈', cleanup: '◇', library: '▤',
} as const;

export function UiIcon({ name }: { name: keyof typeof symbols }) {
  return <span className={`ui-icon ui-icon-${name}`} aria-hidden="true">{symbols[name]}</span>;
}
