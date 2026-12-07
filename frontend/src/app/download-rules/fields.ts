export function invalidRegexLine(value: string): number | undefined {
  const lines = value.split(/\r?\n/);
  for (const [index, line] of lines.entries()) {
    if (!line.trim()) continue;
    try {
      new RegExp(line.trim(), 'iu');
    } catch {
      return index + 1;
    }
  }
}

export function parseEpisodes(value: string): number[] | null {
  const fields = value.trim().split(/[,，、\s]+/);
  const episodes = fields.map(Number);
  if (fields.some((field) => !/^\d+$/.test(field)) ||
      episodes.some((episode) => episode < 1 || episode > 9999) ||
      new Set(episodes).size !== episodes.length) {
    return null;
  }
  return episodes;
}
