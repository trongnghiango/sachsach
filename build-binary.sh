#!/bin/bash
set -e

echo "🔨 Building sachsach binary..."

# Install dependencies
/home/ka/.bun/bin/bun install

# Build to binary
/home/ka/.bun/bin/bun build \
  --compile \
  --minify \
  src/sachsach.ts \
  --outfile dist/sachsach

echo "✅ Binary created: dist/sachsach"
echo ""
echo "Usage: ./dist/sachsach <input_file> <output_directory>"
echo "Example:"
echo "  ./dist/sachsach ~/Downloads/sach.pdf ./output"
