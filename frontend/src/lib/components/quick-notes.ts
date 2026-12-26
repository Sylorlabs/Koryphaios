// Quick notes A: 160 frames over five seconds. Cache only frames actually shown.
const frames: { transform: string; ink: string[] }[] = [];
const { sin, cos } = Math;
const tau = 2 * Math.PI;
const phase = (a: number) =>
  11 * a + 0.6 * sin(3 * a) + 0.33 * sin(5 * a + 0.6) + 0.22 * sin(7 * a + 0.2);

export function pencilFrame(index: number) {
  const i = index % 160;
  if (frames[i]) return frames[i];
  const now = (tau * i) / 160;
  const p = phase(now);
  const angle = -48 + 2.25 * sin(2 * now + 0.1) + 1.4 * cos(p - 0.6) + 0.9 * sin(5 * now);
  // Sample backwards from the tip, even across frame zero. Older ink moves left.
  const points = Array.from({ length: 41 }, (_, j) => {
    const a = now - (tau * 0.192 * j) / 40;
    const old = phase(a);
    const q = old + 0.16 * sin(2 * old + 0.5) + 0.12 * cos(old);
    const height = 1 + 0.18 * sin(4 * a + 0.2) + 0.11 * cos(7 * a + 0.9);
    const travel = ((p - old) * 3.85) / tau;
    const x =
      8.45 + 0.82 * sin(2 * a) + 0.41 * sin(5 * a + 0.7) - 0.93 * sin(q) + 0.38 * cos(q) - travel;
    const y =
      18.6 -
      0.36 * sin(2 * a) -
      0.24 * cos(5 * a) -
      1.55 * sin(q) * height -
      0.2 * sin(2 * q) +
      0.27 * travel;
    return `${x.toFixed(2)} ${y.toFixed(2)}`;
  });
  const ink = [0, 16, 24, 32].map(
    (start, j) => 'M' + points.slice(start, [17, 25, 33, 41][j]).join('L'),
  );
  return (frames[i] = { transform: `translate(${points[0]}) rotate(${angle.toFixed(2)})`, ink });
}

const idle = pencilFrame(0);
export const pencilBody = `
  <g class="agi-ink">${idle.ink
    .map(
      (d, i) =>
        `<path d="${d}" stroke-width="${[1.22, 1.14, 0.94, 0.68][i]}" opacity="${[1, 0.85, 0.5, 0.12][i]}"/>`,
    )
    .join('')}</g>
  <path class="agi-pencil" fill="currentColor" stroke="none" transform="${idle.transform}"
    d="M0 0L3.35 -1.54H15.8V1.54H3.35Z"/>`;

export function animatePencil(node: HTMLElement) {
  const pencil = node.querySelector('.agi-pencil');
  if (!pencil) return;
  const paths = node.querySelectorAll('.agi-ink path');
  const reduced = window.matchMedia('(prefers-reduced-motion: reduce)');
  let request = 0;
  let last = -1;
  let visible = false;
  function tick(ms: number) {
    const index = Math.floor((ms * 32) / 1000) % 160;
    if (last !== index) {
      last = index;
      const frame = pencilFrame(index);
      pencil?.setAttribute('transform', frame.transform);
      paths.forEach((path, j) => path.setAttribute('d', frame.ink[j]));
    }
    if (visible && !reduced.matches) request = requestAnimationFrame(tick);
  }
  function sync() {
    cancelAnimationFrame(request);
    if (reduced.matches) tick(0);
    else if (visible) request = requestAnimationFrame(tick);
  }
  const observer = new IntersectionObserver(([entry]) => {
    visible = entry.isIntersecting;
    sync();
  });
  observer.observe(node);
  reduced.addEventListener('change', sync);
  return () => {
    observer.disconnect();
    reduced.removeEventListener('change', sync);
    cancelAnimationFrame(request);
    visible = false;
    tick(0);
  };
}
