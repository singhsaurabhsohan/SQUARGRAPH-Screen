const svgNamespace = 'http://www.w3.org/2000/svg';

export function screenIcon(name) {
  const svg = document.createElementNS(svgNamespace, 'svg');
  svg.setAttribute('class', 'screen-icon');
  svg.setAttribute('aria-hidden', 'true');
  const use = document.createElementNS(svgNamespace, 'use');
  use.setAttribute('href', `/assets/icons/screen.svg#${name}`);
  svg.append(use);
  return svg;
}
