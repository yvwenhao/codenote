'use strict';

const accents = ['#35a6cf', '#e98a52', '#4bb88a', '#aa85e8', '#dd77a6', '#5c91e3', '#cd9c41', '#8baa46', '#ed7271', '#32aaa5'];

// The shaft and the dark notch are what desktop/CodeConnector.cs (ArrowMarker) recognises on screen:
// keep the notch colour, the 5..11 shaft band and the shaft extending past the notch when restyling the head.
function markerSvg(accent) {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="26" height="16" viewBox="0 0 26 16">
  <path fill="${accent}" stroke="${accent}" stroke-width="1.6" stroke-linejoin="round" d="M1.7 8 9.7 2.3v11.4Z"/>
  <path fill="${accent}" d="M9 5h17v6H9Z"/>
  <path fill="#1b324a" shape-rendering="crispEdges" d="M15 7h7v2h-7z"/>
</svg>\n`;
}

module.exports = { accents, markerSvg };
