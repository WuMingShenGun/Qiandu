import type { ReadingMode } from '@qiandu/shared';

export function QianduBrandMark({
  compact = false,
}: {
  readonly compact?: boolean;
}) {
  return (
    <span className="inline-flex items-center gap-2 whitespace-nowrap text-[var(--qiandu-accent)]">
      <svg
        viewBox="0 0 36 36"
        className={compact ? 'h-6 w-6 shrink-0' : 'h-7 w-7 shrink-0'}
        fill="currentColor"
        aria-hidden="true"
      >
        <path d="M2 6Q11 5 17 11V31Q11 25 2 26Z M34 6Q25 5 19 11V31Q25 25 34 26Z" />
        <path
          fill="none"
          stroke="var(--qiandu-paper)"
          strokeWidth="1.7"
          d="M2 13Q11 12 18 19Q25 12 34 13M2 19Q11 18 18 25Q25 18 34 19"
        />
      </svg>
      <span
        className={`font-serif font-bold tracking-[0.12em] text-[var(--qiandu-ink)] ${
          compact ? 'text-lg leading-none' : 'text-[22px] leading-none'
        }`}
      >
        潜读
      </span>
    </span>
  );
}

export function EditorialLandscape() {
  const ridgeTrees = Array.from({ length: 48 }, (_, index) => {
    const height = 7 + ((index * 29) % 21) * (1 + index / 34);
    return `M${376 + index * 4.6} ${186 - index * 0.65}l3 -${height} 3 ${height}`;
  }).join('');

  return (
    <svg
      className="qiandu-landscape-mask pointer-events-none absolute right-0 bottom-0 -z-0 hidden h-full w-[54%] text-[var(--qiandu-landscape)] opacity-70 sm:block"
      viewBox="0 0 600 260"
      preserveAspectRatio="xMaxYMax slice"
      aria-hidden="true"
    >
      <g fill="currentColor">
        <circle cx="340" cy="92" r="36" fill="#c9663d" opacity="0.72" />
        <path
          opacity="0.16"
          d="M0 161 90 108 114 112 161 74 175 74 194 62 224 84 240 90 257 102 294 111 324 134 410 113 600 83V180H0Z"
        />
        <path
          opacity="0.24"
          d="M0 174 105 135 165 107 211 113 272 141 341 149 400 110 432 102 477 76 507 68 542 34 582 43 600 37V178H0Z"
        />
        <path
          opacity="0.36"
          d="M0 130 52 122 97 131 156 132 189 146 242 154 288 177H0ZM254 178 346 159 391 142 450 134 498 115 556 110 600 76V178Z"
        />
        <path
          opacity="0.58"
          d="M322 181 391 170 416 158 475 147 532 112 566 107 600 81V183Z"
        />
        <path d={ridgeTrees} opacity="0.48" />
        <path d="M363 187Q399 172 448 162T600 109V192Z" />
        <path opacity="0.08" d="M70 180 600 184V260H140Z" />
        {Array.from({ length: 42 }, (_, index) => (
          <path
            key={index}
            stroke="currentColor"
            strokeWidth="0.8"
            opacity={0.12 + (index % 4) * 0.06}
            d={`M${(index * 167) % 585} ${184 + ((index * 23) % 74)}h${12 + ((index * 19) % 86)}`}
          />
        ))}
        <path
          opacity="0.82"
          d="M419 260Q457 245 489 244L561 216 600 205V260Z"
        />
      </g>
    </svg>
  );
}

interface CoverPalette {
  readonly bg: string;
  readonly fg: string;
  readonly accent: string;
  readonly motif: 'orbits' | 'waves' | 'arch' | 'horizon' | 'grid' | 'sun';
}

const COVER_PALETTES: readonly CoverPalette[] = [
  { bg: '#1d4746', fg: '#fff2ce', accent: '#dd744a', motif: 'orbits' },
  { bg: '#e9e0ca', fg: '#2f3a31', accent: '#a34426', motif: 'horizon' },
  { bg: '#b84c29', fg: '#fff0cf', accent: '#f3d499', motif: 'arch' },
  { bg: '#273451', fg: '#efcf90', accent: '#c9885b', motif: 'waves' },
  { bg: '#d8d7bc', fg: '#282c27', accent: '#496759', motif: 'grid' },
  { bg: '#45372b', fg: '#f4e6d2', accent: '#d98a5b', motif: 'sun' },
];

function hashSeed(input: string): number {
  let hash = 2166136261;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

function splitCoverTitleLines(title: string): readonly string[] {
  const clean = title.trim() || '未命名文档';
  if (clean.length <= 8) {
    return [clean];
  }
  const hasSpaces = /\s+/.test(clean);
  if (hasSpaces) {
    const words = clean.split(/\s+/);
    const lines: string[] = [];
    let current = '';
    for (const word of words) {
      const candidate = current ? `${current} ${word}` : word;
      if (candidate.length <= 13 || !current) {
        current = candidate;
      } else {
        lines.push(current);
        current = word;
      }
      if (lines.length === 2) {
        break;
      }
    }
    if (current && lines.length < 3) {
      lines.push(current.length > 15 ? `${current.slice(0, 14)}…` : current);
    }
    return lines;
  }

  const lines: string[] = [];
  for (let start = 0; start < clean.length && lines.length < 3; start += 7) {
    const slice = clean.slice(start, start + 7);
    if (lines.length === 2 && start + 7 < clean.length) {
      lines.push(`${slice.slice(0, 6)}…`);
    } else {
      lines.push(slice);
    }
  }
  return lines;
}

interface BookCoverArtProps {
  readonly bookId: string;
  readonly title: string;
  readonly readingMode: ReadingMode;
  readonly className?: string;
}

export function BookCoverArt({
  bookId,
  title,
  readingMode,
  className = '',
}: BookCoverArtProps) {
  const palette =
    COVER_PALETTES[hashSeed(`${bookId}:${title}`) % COVER_PALETTES.length]!;
  const lines = splitCoverTitleLines(title);
  const modeLabel = readingMode === 'cognitive' ? '认知理解' : '阅读体悟';

  return (
    <span
      className={`qiandu-cover aspect-[200/278] w-full ${className}`}
      style={{ backgroundColor: palette.bg, color: palette.fg }}
      aria-hidden="true"
    >
      <svg
        viewBox="0 0 200 278"
        className="block h-full w-full"
        fill="currentColor"
      >
        {/* Subtle inner editorial border */}
        <rect
          x="14"
          y="12"
          width="174"
          height="254"
          fill="none"
          stroke="currentColor"
          strokeWidth="0.6"
          opacity="0.28"
        />

        {/* Deterministic warm-editorial motif */}
        {palette.motif === 'orbits' && (
          <g opacity="0.88">
            <circle cx="122" cy="158" r="30" fill={palette.accent} />
            {Array.from({ length: 14 }, (_, idx) => (
              <ellipse
                key={idx}
                cx="102"
                cy="168"
                rx="64"
                ry="28"
                transform={`rotate(${idx * 12.5} 102 168)`}
                fill="none"
                stroke="currentColor"
                strokeWidth="0.7"
                opacity="0.45"
              />
            ))}
          </g>
        )}

        {palette.motif === 'waves' && (
          <g fill="none" stroke="currentColor" strokeWidth="0.7" opacity="0.55">
            <circle cx="102" cy="154" r="46" opacity="0.45" />
            {Array.from({ length: 16 }, (_, idx) => (
              <path
                key={idx}
                d={`M20 ${160 + idx * 5.2}q41 ${-24 + idx * 1.4} 82 0t80 0`}
              />
            ))}
          </g>
        )}

        {palette.motif === 'arch' && (
          <g>
            <path
              d="M42 224V152a60 60 0 0 1 120 0v72Z"
              fill={palette.accent}
              opacity="0.26"
            />
            <circle
              cx="102"
              cy="154"
              r="34"
              fill={palette.accent}
              opacity="0.8"
            />
            <path
              d="M52 224V156a50 50 0 0 1 100 0v68"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.2"
              opacity="0.65"
            />
          </g>
        )}

        {palette.motif === 'horizon' && (
          <g>
            <circle
              cx="136"
              cy="140"
              r="24"
              fill={palette.accent}
              opacity="0.8"
            />
            <path
              d="M16 196 68 158 112 174 156 146 186 168V232H16Z"
              opacity="0.24"
            />
            <path d="M16 212 86 178 144 198 186 180V232H16Z" opacity="0.42" />
          </g>
        )}

        {palette.motif === 'grid' && (
          <g>
            <rect
              x="46"
              y="132"
              width="110"
              height="92"
              fill={palette.accent}
              opacity="0.24"
            />
            <circle
              cx="96"
              cy="166"
              r="36"
              fill={palette.accent}
              opacity="0.72"
            />
            <path d="M52 224l46-68 48 68Z" fill="currentColor" opacity="0.28" />
          </g>
        )}

        {palette.motif === 'sun' && (
          <g>
            <circle
              cx="102"
              cy="168"
              r="40"
              fill={palette.accent}
              opacity="0.82"
            />
            <line
              x1="28"
              y1="196"
              x2="174"
              y2="196"
              stroke="currentColor"
              strokeWidth="1.1"
              opacity="0.55"
            />
            <line
              x1="44"
              y1="208"
              x2="158"
              y2="208"
              stroke="currentColor"
              strokeWidth="0.8"
              opacity="0.35"
            />
          </g>
        )}

        {/* Title block */}
        <g textAnchor="middle" fontWeight="700">
          {lines.map((line, idx) => (
            <text
              key={`${line}-${idx}`}
              x="101"
              y={54 + idx * 24}
              fontSize={lines.length === 1 && line.length <= 5 ? 21 : 17}
            >
              {line}
            </text>
          ))}
        </g>

        {/* Bottom reading mode stamp */}
        <text
          x="101"
          y="252"
          textAnchor="middle"
          fontSize="9.5"
          letterSpacing="2.4"
          opacity="0.78"
        >
          {modeLabel}
        </text>
      </svg>
    </span>
  );
}
