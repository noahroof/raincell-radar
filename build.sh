#!/bin/sh
set -e
cd "$(dirname "$0")"
rm -rf dist && mkdir -p dist
npx esbuild src/main.js --bundle --minify --format=iife --target=es2019,safari14 --inject:src/shim.js --loader:.json=json --outfile=dist/app.js
cp node_modules/leaflet/dist/leaflet.css dist/app.css
cp src/index.html src/manifest.webmanifest src/icon-*.png dist/
touch dist/.nojekyll
