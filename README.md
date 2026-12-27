# OrbitSplit — split any bill, settle on Stellar

Bill-splitting with SEP-7 payment links and Horizon reconciliation: no accounts, no server, the chain is the receipt.

OrbitSplit turns bill splitting into SEP-7 payment links prefilled with exact share and memo bill id; settlement read from Horizon records, no accounts/server/database. Stroop-exact BigInt math, unit tests 5/5.

Verified on Stellar testnet: 30 XLM split 10/10/10, memo os-team-dinner-5x3puz, txs:
- 3a5860b81bf3a6a700168ab3930454c2f9878d9085674a6c9f5d337b06541127
- c6e50a199c99d7a8b8b868db2c317b48174b03fdd227508067a7758c058a6b3d
- bad1372688c563a34cf84ec950db82f82aba4e608535e99a9287fa6a6c52a4a2

## Project files

The full project is in `orbitsplit.zip` in this repository. Unzip it to get: README.md, package.json, demo.mjs, test.mjs, src/, web/, evidence.json, LICENSE.
