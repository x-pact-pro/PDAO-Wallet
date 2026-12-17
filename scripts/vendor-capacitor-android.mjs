import { cp, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const modules = [
  ['@capacitor/android/capacitor', 'capacitor-android'],
  ['@capacitor/app/android', 'capacitor-app'],
  ['@capacitor/browser/android', 'capacitor-browser'],
  ['@capacitor/splash-screen/android', 'capacitor-splash-screen'],
];

for (const [sourceRelative, destinationName] of modules) {
  const source = path.join(root, 'node_modules', sourceRelative);
  const destination = path.join(root, 'android', destinationName);
  await mkdir(destination, { recursive: true });
  await cp(path.join(source, 'build.gradle'), path.join(destination, 'build.gradle'));
  await cp(path.join(source, 'src'), path.join(destination, 'src'), { recursive: true });

  const packageRoot = path.dirname(source);
  await cp(path.join(packageRoot, 'LICENSE'), path.join(destination, 'LICENSE'));

  for (const optionalFile of ['proguard-rules.pro', 'lint.xml', 'lint-baseline.xml']) {
    try {
      await cp(path.join(source, optionalFile), path.join(destination, optionalFile));
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
}

// Keep the production WebView build from requesting microphone access. The
// Android wallet surfaces typed assistant input; browser-based voice stays on
// the web surface and is hidden inside the native Android app.
const bridgeClient = path.join(root, 'android', 'capacitor-android', 'src', 'main', 'java', 'com', 'getcapacitor', 'BridgeWebChromeClient.java');
let bridgeSource = await readFile(bridgeClient, 'utf8');
const permissionMethod = /    @Override\n    public void onPermissionRequest\(final PermissionRequest request\) \{[\s\S]*?\n    \}\n\n    \/\*\*/;
const safePermissionMethod = `    @Override
    public void onPermissionRequest(final PermissionRequest request) {
        String[] requestedResources = request.getResources();
        if (Arrays.asList(requestedResources).contains(PermissionRequest.RESOURCE_AUDIO_CAPTURE)) {
            request.deny();
            return;
        }
        List<String> permissionList = new ArrayList<>();
        if (Arrays.asList(requestedResources).contains(PermissionRequest.RESOURCE_VIDEO_CAPTURE)) {
            permissionList.add(Manifest.permission.CAMERA);
        }
        if (!permissionList.isEmpty()) {
            String[] permissions = permissionList.toArray(new String[0]);
            permissionListener = (isGranted) -> {
                if (isGranted) {
                    request.grant(new String[] { PermissionRequest.RESOURCE_VIDEO_CAPTURE });
                } else {
                    request.deny();
                }
            };
            permissionLauncher.launch(permissions);
        } else {
            request.grant(requestedResources);
        }
    }

    /**`;
if (!permissionMethod.test(bridgeSource)) {
  throw new Error('Could not find Capacitor WebView permission handler to enforce the Android microphone policy.');
}
bridgeSource = bridgeSource.replace(permissionMethod, safePermissionMethod);
await writeFile(bridgeClient, bridgeSource);

const settings = modules
  .map(([, name]) => `include ':${name}'\nproject(':${name}').projectDir = new File('./${name}')`)
  .join('\n\n');
await writeFile(path.join(root, 'android', 'capacitor.settings.gradle'), `${settings}\n`);

console.log(`Vendored ${modules.length} Capacitor Android projects into android/.`);
