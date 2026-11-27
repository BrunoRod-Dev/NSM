const sets = {
  'metal-slug': 'mslug', 'metal-slug-2': 'mslug2', 'metal-slug-x': 'mslugx',
  'metal-slug-3': 'mslug3', 'metal-slug-4': 'mslug4', 'metal-slug-5': 'mslug5',
};
// EmulatorJS 4.2.3 data: same-origin when the self-hosted copy is deployed,
// the pinned CDN otherwise. loader.js reads EJS_pathtodata synchronously, so
// the probe starts as soon as this module loads and configure() snapshots the
// current decision before player.js appends loader.js; a probe that finishes
// late only repoints the variable before loader.js runs (it is the only reader).
const EJS_CDN_DATA = 'https://cdn.emulatorjs.org/4.2.3/data/';
const EJS_LOCAL_DATA = `${location.origin}/emulatorjs-data/`;
let ejsDataPath = EJS_CDN_DATA;
const probeLocalData = async () => {
  try {
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), 2000);
    const response = await fetch(EJS_LOCAL_DATA + 'emulator.min.css', { cache: 'no-store', signal: abort.signal });
    clearTimeout(timer);
    const type = response.headers.get('content-type') || '';
    void response.body?.cancel();
    // Dev servers answer unknown routes with the SPA shell: never take HTML.
    if (response.ok && !type.includes('text/html')) ejsDataPath = EJS_LOCAL_DATA;
  } catch {
    // No local copy (dev without Caddy, download pending): stay on the CDN.
  }
  window.EJS_pathtodata = ejsDataPath;
};
void probeLocalData();
export function configureNeoGeo({ player, files }) {
  const set = sets[player.gameId];
  if (!set) throw new Error('Juego Neo Geo desconocido.');
  window.EJS_player = '#game';
  window.EJS_core = 'arcade';
  window.EJS_gameUrl = new File([files['game.chd']], set + '.zip');
  window.EJS_biosUrl = '';
  window.EJS_externalFiles = { '/neogeo.zip': new File([files['bios.bin']], 'neogeo.zip') };
  window.EJS_gameName = player.game.name;
  window.EJS_gameID = 210000 + Object.keys(sets).indexOf(player.gameId);
  window.EJS_pathtodata = ejsDataPath;
  window.EJS_language = 'es-ES';
  window.EJS_threads = false;
  window.EJS_forceLegacyCores = true;
  window.EJS_startOnLoaded = false;
  window.EJS_Buttons = Object.fromEntries(['playPause', 'restart', 'mute', 'settings', 'fullscreen', 'saveState', 'loadState', 'screenRecord', 'gamepad', 'cheat', 'volumeSlider', 'saveSavFiles', 'loadSavFiles', 'quickSave', 'quickLoad', 'screenshot', 'cacheManager', 'exitEmulation', 'netplay', 'diskButton', 'contextMenu'].map(key => [key, false]));
  window.EJS_defaultOptions = { 'virtual-gamepad': 'disabled', ejs_threads: 'disabled', webgl2Enabled: 'disabled', vsync: 'disabled' };
  window.EJS_ready = () => {
    const emulator = window.EJS_emulator;
    if (emulator) { emulator.keyChange = () => {}; emulator.gamepadEvent = () => {}; }
    if (emulator) {
      const original = emulator.preGetSetting;
      const fixed = { ejs_threads: 'disabled', webgl2Enabled: 'disabled' };
      emulator.preGetSetting = function(name) { return Object.hasOwn(fixed, name) ? fixed[name] : original.call(this, name); };
    }
    const prototype = window.EJS_GameManager?.prototype;
    if (prototype && player.seat > 0) {
      prototype.mountFileSystems = async function() {
        this.mkdir('/data'); this.mkdir('/data/saves');
        this.FS.mount(this.FS.filesystems.MEMFS, {}, '/data/saves');
      };
    }
    if (prototype?.writeFile) {
      const write = prototype.writeFile;
      prototype.writeFile = function(path, data) {
        return write.call(this, path, data instanceof ArrayBuffer ? new Uint8Array(data) : data);
      };
    }
    if (prototype?.getRetroArchCfg) {
      const original = prototype.getRetroArchCfg;
      prototype.getRetroArchCfg = function () {
        let config = original.call(this);
        for (const [key, value] of Object.entries({ pause_nonactive: 'false', pause_on_disconnect: 'false', video_vsync: 'false' })) {
          const pattern = new RegExp('^' + key + '\\s*=.*$', 'gm');
          config = pattern.test(config) ? config.replace(pattern, key + ' = ' + value) : config + '\n' + key + ' = ' + value + '\n';
        }
        return config;
      };
    }
    document.querySelector('#game .ejs_start_button')?.click();
  };
}
