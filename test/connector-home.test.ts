import { describe, expect, it } from "vitest";

import { walletHome } from "../src/connector/home.js";
import type { WalletView } from "../src/wallet.js";

const NIGHT = "0".repeat(64);
const OTHER = "ab".repeat(32);

/** A view with only what the home screen reads. */
const view = (over: Record<string, unknown> = {}): WalletView =>
  ({
    addresses: { shielded: "mn_shield-addr_preprod1shielded", unshielded: "mn_addr_preprod1unshielded", dust: "mn_dust_preprod1dust" },
    served: { shielded: true, dust: true },
    shielded: { height: 10, coins: [], balances: [] },
    dust: { chains: [], balance: "0" },
    unshielded: { served: true, height: 10, outputs: [], balances: [] },
    idleNight: { outputs: 0, value: "0", generated: "0", later: 0, registering: false },
    send: { sent: [] },
    ...over,
  }) as unknown as WalletView;

const text = (html: string): string => html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");

describe("the connector page's view of an open wallet", () => {
  it("shows a new wallet's three addresses, each with a Copy button, and that it holds nothing", () => {
    const html = walletHome(view());
    for (const address of ["mn_addr_preprod1unshielded", "mn_shield-addr_preprod1shielded", "mn_dust_preprod1dust"]) {
      expect(html).toContain(`data-copy="${address}"`);
      expect(html).toContain(`>${address}</div>`);
    }
    const shown = text(html);
    expect(shown).toContain("DUST None yet: Dust comes from registered Night 0");
    expect(shown).toContain("NIGHT No unshielded output 0");
    expect(shown).toContain("No shielded coin.");
  });

  it("shows Dust in DUST, Night with its six decimals, a named shielded token, and another by its type's first bytes", () => {
    const html = walletHome(
      view({
        dust: { chains: [{}, {}], balance: "1999579000000000" },
        unshielded: { served: true, height: 10, outputs: [{ type: NIGHT, spent: false }, { type: NIGHT, spent: true }], balances: [{ type: NIGHT, value: "1000500000", spendable: "1000500000" }] },
        shielded: {
          height: 10,
          coins: [{ type: "a5c902be8fff1a0c3f10a926b24c3eaa8a93215535915b5af47d2c6a59febab5", spent: false }, { type: OTHER, spent: false }, { type: OTHER, spent: false }],
          balances: [{ type: "a5c902be8fff1a0c3f10a926b24c3eaa8a93215535915b5af47d2c6a59febab5", value: "2500000" }, { type: OTHER, value: "7" }],
        },
      }),
    );
    const shown = text(html);
    expect(shown).toContain("DUST 2 chains 1.999579");
    expect(shown).toContain("NIGHT 1 output 1,000.5");
    expect(shown).toContain("twUSDC 1 coin 2.5");
    expect(shown).toContain("abababab… 2 coins 7");
  });

  it("says what is missing: no Dust key, modules the server does not serve, no unshielded key", () => {
    const shown = text(walletHome(view({ dust: null, unshielded: null, served: { shielded: false, dust: true }, addresses: { shielded: "mn_shield-addr_preprod1shielded", unshielded: null, dust: null } })));
    expect(shown).toContain("No Dust key: this wallet cannot pay a fee");
    expect(shown).toContain("This server does not serve shielded tokens");
    expect(shown).not.toContain("NIGHT");
    expect(shown).not.toContain("Unshielded Night");
    expect(text(walletHome(view({ served: { shielded: true, dust: false } })))).toContain("This server does not serve Dust");
    expect(text(walletHome(view({ unshielded: { served: false, height: null, outputs: [], balances: [] } })))).toContain("This server does not serve unshielded tokens");
  });

  it("escapes what it shows", () => {
    expect(walletHome(view({ addresses: { shielded: `"><script>`, unshielded: null, dust: null } }))).not.toContain("<script>");
  });

  it("puts a button under the Night balance to register Night that generates no Dust, follows the registration, and says what it did", () => {
    const idle = { outputs: 2, value: "1000500000", generated: "12345000000000", later: 0, registering: false };
    const held = { unshielded: { served: true, height: 10, outputs: [{ type: NIGHT, spent: false }, { type: NIGHT, spent: false }, { type: OTHER, spent: false }], balances: [{ type: NIGHT, value: "1000500000", spendable: "1000500000" }, { type: OTHER, value: "3", spendable: "3" }] } };
    const asking = walletHome(view({ ...held, idleNight: idle }));
    expect(asking).toContain('data-action="register-night" >Register for Dust</button>');
    const shown = text(asking);
    // Right under the Night balance, before the next token's.
    expect(shown).toContain("NIGHT 2 outputs 1,000.5 1,000.5 NIGHT in 2 outputs generates no Dust, so this wallet cannot pay a fee with it.");
    // One line and the button: how a registration works is not explained here.
    expect(shown).not.toContain("Registering sends");
    expect(asking.indexOf('id="home-register"')).toBeGreaterThan(asking.indexOf('id="home-balances"'));
    expect(asking.indexOf('id="home-register"')).toBeLessThan(asking.indexOf(`${OTHER.slice(0, 8)}…`));
    expect(asking.match(/id="home-register"/g)).toHaveLength(1);

    // Under way: the button is off and the steps are listed.
    const running = walletHome(view({ idleNight: idle }), { running: true, problem: "", steps: [{ step: "Night and signature", state: "done", ms: 3, note: "2 outputs" }, { step: "Submit", state: "running", ms: 0, note: "" }] });
    expect(running).toContain('data-action="register-night" disabled>Registering…</button>');
    expect(text(running)).toContain("✓ Night and signature : 2 outputs");
    expect(text(running)).toContain("… Submit");

    // Ended before its submission: the whole text, and the button to try again.
    const failed = text(walletHome(view({ idleNight: idle }), { running: false, steps: [], problem: "This Night has generated 0.000100 DUST so far <b>" }));
    expect(failed).toContain("This Night has generated 0.000100 DUST so far &lt;b&gt;");
    expect(failed).toContain("Register for Dust");

    // Sent: its Night is marked, so nothing is left to register, and the card says where the registration is.
    const sent = { registration: true, status: "finalized", finalized: { hash: "aa", height: 3_940_000 } };
    const done = text(walletHome(view({ send: { sent: [{ status: "finalized" }, sent] } })));
    expect(done).toContain("NIGHT No unshielded output 0 Registration sent, finalized at height 3,940,000. Its Dust shows after the next sync.");
    // Once a sync saw its Night spent, or when the node refused it, the card says nothing more.
    expect(walletHome(view({ send: { sent: [{ ...sent, settled: "spent" }] } }))).not.toContain("home-register");
    expect(walletHome(view({ send: { sent: [{ ...sent, status: "refused" }] } }))).not.toContain("home-register");
  });

  it("says nothing of registration when all Night generates Dust or it cannot be told, and names Night a sync has to settle", () => {
    expect(walletHome(view())).not.toContain("home-register");
    expect(walletHome(view({ idleNight: null }))).not.toContain("home-register");
    const later = text(walletHome(view({ idleNight: { outputs: 0, value: "0", generated: "0", later: 1, registering: false } })));
    expect(later).toContain("1 Night output just arrived. Whether it generates Dust shows in a moment, or after \"Sync now\".");
  });
});
