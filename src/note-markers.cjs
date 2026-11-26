'use strict';

const accents = ['#35a6cf', '#e98a52', '#4bb88a', '#aa85e8', '#dd77a6', '#5c91e3', '#cd9c41', '#8baa46', '#ed7271', '#32aaa5'];

function markerSvg(accent) {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="26" height="16" viewBox="0 0 26 16">
  <path fill="${accent}" d="M0 8 10 0v5h16v6H10v5Z"/>
  <path fill="#1b324a" shape-rendering="crispEdges" d="M15 7h7v2h-7z"/>
</svg>\n`;
}

module.exports = { accents, markerSvg };
