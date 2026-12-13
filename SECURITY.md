# Security Policy

## Supported Versions

We actively maintain and support the latest release of VoidDrop. We highly recommend all users and self-hosters update to the latest version immediately when updates are published.

| Version | Supported |
| ------- | --------- |
| v1.0.x  | ✅ Yes     |
| < v1.0  | ❌ No      |

## Our Commitment to Privacy & Security

VoidDrop encrypts file contents and manifests on the client. The signaling service can read the authenticated SDP and ICE payloads and observe the IP addresses of connecting clients. A TURN relay can observe traffic volume, timing, and encrypted packets.

Browser users trust the code delivered by the VoidDrop frontend origin. Desktop users trust the app and its update channel. A compromised client or software distribution origin can expose files and credentials.

Because of this architectural design, any potential security vulnerability is treated with the highest priority.

## Reporting a Vulnerability

**Please do not open public issues for security-sensitive bugs or cryptographic vulnerabilities.**

If you discover a vulnerability or potential security issue, please report it privately:

1. **GitHub Private Vulnerability Reporting:** Go to the [Security tab](https://github.com/artemonad/VoidDrop/security) of the VoidDrop repository on GitHub and click on **Report a vulnerability** to submit a private report directly to the maintainers.
2. **Codeberg Confidential Issues:** Go to the [Issues tab](https://codeberg.org/artemonad/VoidDrop/issues) of the VoidDrop repository on Codeberg, click on **New Issue**, and make sure to check the **"This issue is confidential"** checkbox (only repository collaborators will be able to see it) to submit a private report safely.

### What to Include in the Report:
- A detailed description of the vulnerability.
- A proof-of-concept (PoC) or step-by-step instructions to reproduce the issue.
- Potential impact (e.g., local memory leaks, remote key exhaustion, signaling manipulation).

Thank you for helping keep VoidDrop secure!
