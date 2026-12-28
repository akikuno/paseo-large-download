/** Binary units, matching how Windows and Paseo count a "64 MB" file. */
export function formatSize(bytes: number) {
  const units = ["B", "KB", "MB", "GB", "TB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${unit === 0 ? value : value.toFixed(1)} ${units[unit]}`;
}

export function percent(sent: number, size: number) {
  return size === 0 ? 100 : Math.floor((sent / size) * 100);
}
