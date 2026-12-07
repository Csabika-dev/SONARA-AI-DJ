// The local native modules keep their own tests next to their code (mobile/modules/*/test). Importing them here
// runs them with `npm test` at the repo root and with the Android CI step (node --test "test/**/*.test.js" in mobile/).
import '../modules/sonara-auto/test/sonara-auto.test.js';
