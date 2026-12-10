// The replay child, run from source: the test runner's own script is not it.
import {serveReplay} from '../../lib/provenance/replay-child.js';

await serveReplay();
process.exit(0);
