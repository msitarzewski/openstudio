const ITUNES_NAMESPACE = 'http://www.itunes.com/dtds/podcast-1.0.dtd';
const ATOM_NAMESPACE = 'http://www.w3.org/2005/Atom';
const CHAPTERS_NAMESPACE = 'http://podlove.org/simple-chapters';

function text(value) {
  let cleaned = '';
  for (const character of String(value ?? '')) {
    const codePoint = character.codePointAt(0);
    if (
      codePoint === 0x9 ||
      codePoint === 0xa ||
      codePoint === 0xd ||
      (codePoint >= 0x20 && codePoint <= 0xd7ff) ||
      (codePoint >= 0xe000 && codePoint <= 0xfffd) ||
      (codePoint >= 0x10000 && codePoint <= 0x10ffff)
    ) {
      cleaned += character;
    }
  }
  return cleaned;
}

function xml(value) {
  return text(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

function metadataValue(value) {
  // ffmpeg joins a line that ends in a backslash with the next one, even when
  // that backslash is escaped, so a value must never end in one.
  return text(value)
    .replace(/\\$/, '\\ ')
    .replaceAll('\\', '\\\\')
    .replaceAll('=', '\\=')
    .replaceAll(';', '\\;')
    .replaceAll('#', '\\#')
    .replace(/\r\n|\r|\n/g, '\\\n');
}

function nonNegativeNumber(value) {
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number : 0;
}

function seconds(value) {
  return Math.floor(nonNegativeNumber(value));
}

function milliseconds(value) {
  return Math.round(nonNegativeNumber(value) * 1000);
}

function sortedChapters(chapters, duration) {
  const maximum = nonNegativeNumber(duration);
  return Array.isArray(chapters)
    ? chapters
      .map((chapter, index) => ({
        index,
        at: Number(chapter?.at),
        title: chapter?.title,
      }))
      .filter(({ at }) => Number.isFinite(at) && at >= 0 && at <= maximum)
      .sort((left, right) => left.at - right.at || left.index - right.index)
    : [];
}

function timestamp(value) {
  const number = Number(value);
  const date = Number.isFinite(number) ? new Date(number) : new Date(0);
  return Number.isNaN(date.getTime()) ? new Date(0).toUTCString() : date.toUTCString();
}

function chapterTime(value) {
  const totalMilliseconds = milliseconds(value);
  const totalSeconds = Math.floor(totalMilliseconds / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const wholeSeconds = totalSeconds % 60;
  const fraction = totalMilliseconds % 1000;
  return [
    String(hours).padStart(2, '0'),
    String(minutes).padStart(2, '0'),
    `${String(wholeSeconds).padStart(2, '0')}.${String(fraction).padStart(3, '0')}`,
  ].join(':');
}

function optionalTag(lines, indent, name, value) {
  if (value !== undefined && value !== null && text(value) !== '') {
    lines.push(`${indent}<${name}>${xml(value)}</${name}>`);
  }
}

export function buildFeed({ station = {}, episodes = [] } = {}) {
  const stationUrl = text(station.url);
  const feedUrl = `${stationUrl.replace(/\/+$/, '')}/podcast.xml`;
  const orderedEpisodes = (Array.isArray(episodes) ? episodes : [])
    .map((episode, index) => ({ episode: episode ?? {}, index }))
    .sort((left, right) => {
      const leftPublished = Number(left.episode.publishedAt);
      const rightPublished = Number(right.episode.publishedAt);
      const leftTime = Number.isFinite(leftPublished) ? leftPublished : 0;
      const rightTime = Number.isFinite(rightPublished) ? rightPublished : 0;
      return rightTime - leftTime || left.index - right.index;
    });

  const lines = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<rss version="2.0" xmlns:itunes="${ITUNES_NAMESPACE}" xmlns:atom="${ATOM_NAMESPACE}" xmlns:psc="${CHAPTERS_NAMESPACE}">`,
    '  <channel>',
    `    <title>${xml(station.name)}</title>`,
    `    <link>${xml(stationUrl)}</link>`,
    `    <description>${xml(station.description)}</description>`,
    `    <atom:link href="${xml(feedUrl)}" rel="self" type="application/rss+xml"/>`,
  ];

  optionalTag(lines, '    ', 'language', station.language);
  optionalTag(lines, '    ', 'itunes:author', station.author);
  if (text(station.imageUrl) !== '') {
    lines.push(`    <itunes:image href="${xml(station.imageUrl)}"/>`);
  }
  lines.push('    <itunes:explicit>false</itunes:explicit>');

  for (const { episode } of orderedEpisodes) {
    lines.push(
      '    <item>',
      `      <title>${xml(episode.title)}</title>`,
      `      <guid isPermaLink="false">${xml(episode.id)}</guid>`,
      `      <pubDate>${timestamp(episode.publishedAt)}</pubDate>`,
      `      <enclosure url="${xml(episode.audioUrl)}" length="${seconds(episode.bytes)}" type="audio/mpeg"/>`,
      `      <itunes:duration>${seconds(episode.duration)}</itunes:duration>`,
      '      <itunes:explicit>false</itunes:explicit>',
    );
    optionalTag(lines, '      ', 'description', episode.description);
    optionalTag(lines, '      ', 'itunes:author', episode.author);
    if (episode.voicesUrl) {
      lines.push(`      <atom:link href="${xml(episode.voicesUrl)}" rel="describedby" type="application/json"/>`);
    }

    const chapters = sortedChapters(episode.chapters, episode.duration);
    if (chapters.length > 0) {
      lines.push('      <psc:chapters version="1.2">');
      for (const chapter of chapters) {
        lines.push(
          `        <psc:chapter start="${chapterTime(chapter.at)}" title="${xml(chapter.title)}"/>`,
        );
      }
      lines.push('      </psc:chapters>');
    }
    lines.push('    </item>');
  }

  lines.push('  </channel>', '</rss>');
  return `${lines.join('\n')}\n`;
}

export function buildMetadata({
  title = '',
  author = '',
  album = '',
  date = '',
  description = '',
  chapters = [],
  duration = 0,
} = {}) {
  const normalizedChapters = sortedChapters(chapters, duration);
  const lines = [
    ';FFMETADATA1',
    `title=${metadataValue(title)}`,
    `artist=${metadataValue(author)}`,
    `album=${metadataValue(album)}`,
    `date=${metadataValue(date)}`,
    `comment=${metadataValue(description)}`,
  ];

  normalizedChapters.forEach((chapter, index) => {
    const nextAt = normalizedChapters[index + 1]?.at ?? duration;
    lines.push(
      '',
      '[CHAPTER]',
      'TIMEBASE=1/1000',
      `START=${milliseconds(chapter.at)}`,
      `END=${milliseconds(nextAt)}`,
      `title=${metadataValue(chapter.title)}`,
    );
  });

  return `${lines.join('\n')}\n`;
}
