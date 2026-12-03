#!/usr/bin/env bash
# The one gate of this repo: unit tests, the manifest and layout check, and the
# plugin directory check. Exits non-zero at the first failure.
set -euo pipefail

cd "$(dirname "$0")/.."

claude plugin test .
claude plugin validate . --strict
claude plugin validate . --profile directory
