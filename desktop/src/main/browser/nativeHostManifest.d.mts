export declare const NATIVE_HOST_NAME: "com.continue.desktop";
export declare const BROWSER_EXTENSION_ID: "pjnnfabgdliijhdadaiaagbagjgehfnf";

export declare function nativeHostManifestPath(configHome: string): string;

export declare function installNativeHostManifest(options: {
  configHome: string;
  launcherPath: string;
  extensionId?: string;
}): string;

export declare function removeNativeHostManifest(options: {
  configHome: string;
  extensionId?: string;
}): boolean;
