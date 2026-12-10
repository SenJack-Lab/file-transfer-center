#!/bin/sh
set -eu

rm -rf dist
mkdir -p dist
cp server.js package.json build.sh run.sh dist/
cp -R public dist/public
cp -R seed dist/seed
chmod 755 dist/run.sh
