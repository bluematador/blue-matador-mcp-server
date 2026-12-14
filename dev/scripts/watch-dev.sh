#!/bin/bash

# Runs the Bluematador MCP Server from source with tsx
echo "👀 Starting Bluematador MCP Server from source..."

# Set development environment variables
export NODE_ENV=development
export DEBUG=true

npm run dev