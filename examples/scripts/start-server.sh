#!/bin/bash

# Bluematador MCP Server Startup Script
# This script provides a wrapper that might help with Claude Desktop connectivity

# Set environment variables
export NODE_ENV=production
# Run from the repository root
cd "$(dirname "$0")/../.."

# Start the server
# Requires Node.js 20 or newer on PATH
exec node dist/index.js