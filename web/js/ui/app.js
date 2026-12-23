/**
 * Shipped Studio UI Entry Point.
 * Creates one Studio instance, exposes window.studio on localhost, and mounts the UI.
 */

import { Studio } from '../studio.js';
import { mountStudioApp } from './mount.js';

const studio = new Studio();
if (location.hostname === 'localhost') {
  window.studio = studio;
}

const root = document.getElementById('app');
if (root) {
  mountStudioApp(studio, root);
}
