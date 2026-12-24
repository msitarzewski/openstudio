import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { buildFeed, buildMetadata } from '../server/lib/podcast.js';

function hasCommand(command) {
  return spawnSync(command, ['-version'], { stdio: 'ignore' }).status === 0;
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    encoding: 'utf8',
    timeout: 5000,
    ...options,
  });
  if (result.error) {
    throw result.error;
  }
  assert.equal(
    result.status,
    0,
    `${command} failed:\n${result.stderr || result.stdout}`,
  );
  return result.stdout;
}

function xpath(xml, expression) {
  return run('xmllint', ['--xpath', expression, '-'], { input: xml }).trim();
}

test('buildFeed emits a valid Apple/Spotify RSS feed newest first', { skip: !hasCommand('xmllint') }, () => {
  const feed = buildFeed({
    station: {
      name: 'Open Studio',
      description: 'Stories from the station',
      url: 'https://radio.example',
      imageUrl: 'https://radio.example/station.jpg',
      author: 'The Crew',
      language: 'en-us',
    },
    episodes: [
      {
        id: 'older',
        title: 'Older show',
        description: 'Earlier',
        author: 'Old Host',
        publishedAt: Date.UTC(2024, 0, 1, 12),
        duration: 3661,
        bytes: 1234,
        audioUrl: 'https://radio.example/older.mp3',
        chapters: [
          { at: 10, title: 'Ten' },
          { at: 0, title: 'Start' },
        ],
      },
      {
        id: 'newer',
        title: 'New show',
        description: 'Latest',
        author: 'New Host',
        publishedAt: Date.UTC(2024, 0, 2, 12),
        duration: 120,
        bytes: 5678,
        audioUrl: 'https://radio.example/newer.mp3',
        chapters: [],
      },
    ],
  });

  assert.equal(xpath(feed, 'string(/rss/@version)'), '2.0');
  assert.equal(xpath(feed, 'string(/rss/channel/title)'), 'Open Studio');
  assert.equal(
    xpath(feed, 'string(/rss/channel/*[local-name()="link" and @rel="self"]/@href)'),
    'https://radio.example/podcast.xml',
  );
  assert.equal(xpath(feed, 'string(/rss/channel/item[1]/title)'), 'New show');
  assert.equal(xpath(feed, 'string(/rss/channel/item[2]/title)'), 'Older show');
  assert.equal(
    xpath(feed, 'string(/rss/channel/item[1]/pubDate)'),
    'Tue, 02 Jan 2024 12:00:00 GMT',
  );
  assert.equal(xpath(feed, 'string(/rss/channel/item[1]/enclosure/@type)'), 'audio/mpeg');
  assert.equal(xpath(feed, 'string(/rss/channel/item[1]/enclosure/@length)'), '5678');
  assert.equal(xpath(feed, 'count(/rss/channel/item[1]/*[local-name()="duration"])'), '1');
  assert.equal(xpath(feed, 'count(/rss/channel/item[1]/*[local-name()="explicit"])'), '1');
  assert.equal(
    xpath(feed, 'count(/rss/channel/item[2]/*[local-name()="chapters"]/*[local-name()="chapter"])'),
    '2',
  );
  assert.equal(
    xpath(feed, 'string(/rss/channel/item[2]/*[local-name()="chapters"]/*[local-name()="chapter"][1]/@start)'),
    '00:00:00.000',
  );
});

test('buildFeed neutralizes hostile XML in every text field', { skip: !hasCommand('xmllint') }, () => {
  const hostile = '<tag attr="x">&</tag>\n[CHAPTER]\n\u0000\uD800';
  const feed = buildFeed({
    station: {
      name: `station ${hostile}`,
      description: `description ${hostile}`,
      url: `https://radio.example/${hostile}`,
      imageUrl: `https://radio.example/image?x="${hostile}`,
      author: `station author ${hostile}`,
      language: `language ${hostile}`,
    },
    episodes: [{
      id: `id ${hostile}`,
      title: `title ${hostile}`,
      description: `description ${hostile}`,
      author: `author ${hostile}`,
      publishedAt: Date.UTC(2024, 0, 1),
      duration: 20,
      bytes: 12,
      audioUrl: `https://radio.example/${hostile}`,
      chapters: [{ at: 2, title: `chapter ${hostile}` }],
    }],
  });

  assert.equal(xpath(feed, 'count(/rss)'), '1');
  assert.equal(xpath(feed, 'count(//*[local-name()="tag"])'), '0');
  assert.equal(xpath(feed, 'count(//*[local-name()="CHAPTER"])'), '0');
  assert.match(feed, /&lt;tag attr=&quot;x&quot;&gt;&amp;&lt;\/tag&gt;/);
  assert.doesNotMatch(feed, /[\u0000\uD800]/u);
  assert.equal(
    xpath(feed, 'string(/rss/channel/item/title)'),
    'title <tag attr="x">&</tag>\n[CHAPTER]', // xpath() trims
  );
  assert.equal(
    xpath(feed, 'string(/rss/channel/item/*[local-name()="chapters"]/*[local-name()="chapter"]/@title)'),
    'chapter <tag attr="x">&</tag> [CHAPTER]', // XML turns line breaks in attributes into spaces
  );
});

test('buildFeed omits optional tags when values are absent', () => {
  const feed = buildFeed({
    station: {
      name: 'Minimal',
      description: '',
      url: 'https://radio.example/',
    },
    episodes: [{
      id: 'one',
      title: 'One',
      description: '',
      author: '',
      publishedAt: 0,
      duration: 0,
      bytes: 0,
      audioUrl: 'https://radio.example/one.mp3',
      chapters: [],
    }],
  });

  assert.doesNotMatch(feed, /<language>/);
  assert.doesNotMatch(feed, /<itunes:author>/);
  assert.doesNotMatch(feed, /<itunes:image/);
  // RSS requires a description for the channel, but not for an episode.
  assert.doesNotMatch(feed.slice(feed.indexOf('<item>')), /<description>/);
  assert.doesNotMatch(feed, /<psc:chapters/);
  assert.match(feed, /href="https:\/\/radio\.example\/podcast\.xml"/);
});

test('buildMetadata emits sorted bounded chapters and no injectable lines', () => {
  const metadata = buildMetadata({
    title: 'Title = ; # \\\n[CHAPTER]\nTIMEBASE=1/1',
    author: 'Author\u0000\uD800',
    album: 'Album\r\nkey=stolen',
    date: '2024-01-01\nartist=stolen',
    description: 'Description\n;comment=stolen',
    chapters: [
      { at: 9, title: 'Late = ; # \\\nEND=1' },
      { at: -1, title: 'Before' },
      { at: 2, title: 'Second' },
      { at: 1.5, title: 'First' },
      { at: 10, title: 'Boundary' },
      { at: 11, title: 'After' },
    ],
    duration: 10,
  });

  assert.match(metadata, /^;FFMETADATA1\n/);
  assert.equal(metadata.match(/^\[CHAPTER\]$/gm)?.length, 4);
  assert.equal(metadata.match(/^TIMEBASE=1\/1000$/gm)?.length, 4);
  assert.match(metadata, /START=1500\nEND=2000/);
  assert.match(metadata, /START=2000\nEND=9000/);
  assert.match(metadata, /START=9000\nEND=10000\ntitle=Late/);
  assert.match(metadata, /START=10000\nEND=10000\ntitle=Boundary/);
  assert.equal(metadata.split('\n').filter((line) => line.startsWith('artist=')).length, 1);
  assert.equal(metadata.split('\n').filter((line) => line === 'END=1').length, 0);
  assert.doesNotMatch(metadata, /[\u0000\uD800]/u);
  assert.doesNotMatch(metadata, /(^|\n)TIMEBASE=1\/1($|\n)/);
  assert.ok(metadata.includes('title=Title \\= \\; \\# \\\\\\\n[CHAPTER]\\\nTIMEBASE\\=1/1\n'));
});

test('buildMetadata handles empty chapter lists', () => {
  const metadata = buildMetadata({
    title: 'No chapters',
    author: 'Host',
    album: 'Show',
    date: '2024',
    description: 'Plain',
    chapters: [],
    duration: 30,
  });

  assert.equal(metadata, [
    ';FFMETADATA1',
    'title=No chapters',
    'artist=Host',
    'album=Show',
    'date=2024',
    'comment=Plain',
    '',
  ].join('\n'));
});

const ffmpegAvailable = hasCommand('ffmpeg') && hasCommand('ffprobe');

test('ffmpeg round-trips metadata chapters into an MP3', { skip: !ffmpegAvailable }, () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'openstudio-podcast-'));
  const metadataPath = path.join(directory, 'metadata.txt');
  const outputPath = path.join(directory, 'episode.mp3');

  try {
    fs.writeFileSync(metadataPath, buildMetadata({
      title: 'Test = # episode',
      author: 'Test Host',
      album: 'OpenStudio',
      date: '2024-01-01',
      description: 'A chapter round trip.',
      duration: 2,
      chapters: [
        { at: 0, title: 'Opening' },
        { at: 1, title: 'Closing = now' },
      ],
    }));

    run('ffmpeg', [
      '-hide_banner',
      '-loglevel', 'error',
      '-f', 'lavfi',
      '-i', 'sine=frequency=440:duration=2',
      '-i', metadataPath,
      '-map', '0:a',
      '-map_metadata', '1',
      '-c:a', 'libmp3lame',
      '-q:a', '8',
      '-y',
      outputPath,
    ]);

    const probe = JSON.parse(run('ffprobe', [
      '-v', 'error',
      '-show_format',
      '-show_chapters',
      '-of', 'json',
      outputPath,
    ]));
    assert.equal(probe.format.tags.title, 'Test = # episode');
    assert.equal(probe.format.tags.artist, 'Test Host');
    assert.equal(probe.chapters.length, 2);
    assert.deepEqual(
      probe.chapters.map((chapter) => ({
        start: Number(chapter.start_time),
        end: Number(chapter.end_time),
        title: chapter.tags.title,
      })),
      [
        { start: 0, end: 1, title: 'Opening' },
        { start: 1, end: 2, title: 'Closing = now' },
      ],
    );
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('ffmpeg reads hostile text back as plain text', { skip: !ffmpegAvailable }, () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'openstudio-podcast-'));
  const hostile = 'a = b; # c \\\n[CHAPTER]\nTIMEBASE=1/1\nSTART=0\nEND=1\ntitle=stolen\\';
  try {
    const file = path.join(directory, 'metadata.txt');
    fs.writeFileSync(file, buildMetadata({
      title: hostile, author: hostile, album: hostile, date: '2024', description: hostile,
      chapters: [{ at: 0, title: hostile }], duration: 2,
    }));
    const probe = JSON.parse(run('ffprobe', [
      '-v', 'error', '-f', 'ffmetadata', '-show_format', '-show_chapters', '-of', 'json', file,
    ]));
    assert.equal(probe.chapters.length, 1);
    const kept = `${hostile} `; // a space guards the final backslash
    assert.equal(probe.chapters[0].tags.title, kept);
    assert.deepEqual(probe.format.tags, {
      title: kept, artist: kept, album: kept, date: '2024', comment: kept,
    });
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
