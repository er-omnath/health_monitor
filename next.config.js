/** @type {import('next').NextConfig} */
const nextConfig = {
  output: 'export', // REQUIRED: Forces Next.js to export static HTML files to the 'out' folder
  images: {
    unoptimized: true, // REQUIRED: Capacitor cannot run the Next.js image optimization server
  },
  trailingSlash: true, // HIGHLY RECOMMENDED: Fixes routing issues when loading static HTML files directly in a mobile WebView

  // Windows environments sometimes fail to spawn the TS/ESLint validators during `next build`
  // (e.g. EPERM). We skip them for release packaging; run `npm run lint` and `tsc --noEmit`
  // separately in CI/dev if you want strict enforcement.
  typescript: {
    ignoreBuildErrors: true,
  },
  
  // Keep your existing Webpack configuration for ONNX WASM
  webpack: (config) => {
    config.resolve.alias = {
      ...config.resolve.alias,
      'onnxruntime-web/webgpu': false,
    };

    config.module.rules.push({
      test: /\.wasm$/,
      type: 'asset/resource',
    });

    return config;
  },
};

module.exports = nextConfig;
