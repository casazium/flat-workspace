import { describe, expect, it } from "vitest";
import { checkUrl, DEFAULT_RULES, isPublicAddress, USUAL_PORTS } from "./address.ts";

/**
 * Which addresses link previews may fetch (M1b PR 3, decision 0074). Every way of writing a machine that isn't a public
 * web server is refused, including the forms that slip past a list of refused ranges.
 */

const host = (text: string) => checkUrl(text)?.host ?? null;

describe("positive", () => {
  it("allows http and https to a public name on its usual port, with the path and query kept", () => {
    const target = checkUrl("https://Example.com/a/b?c=d#e")!;
    expect(target.host).toBe("example.com");
    expect(target.port).toBe(443);
    expect(target.literal).toBe(false);
    expect(target.url.pathname + target.url.search).toBe("/a/b?c=d");
    expect(checkUrl("http://example.com/")!.port).toBe(80);
    // The usual port written out is the usual port.
    expect(host("http://example.com:80/")).toBe("example.com");
    expect(host("https://example.com:443/")).toBe("example.com");
  });

  it("allows public IPv4 and IPv6 addresses, written as addresses", () => {
    for (const address of ["8.8.8.8", "1.1.1.1", "93.184.216.34", "11.0.0.1", "172.32.0.1", "100.128.0.1", "198.20.0.1", "223.255.255.255"]) {
      expect(isPublicAddress(address), address).toBe(true);
      expect(checkUrl(`http://${address}/`)?.literal, address).toBe(true);
    }
    for (const address of ["2606:4700:4700::1111", "2a00:1450:4001:82a::200e", "2001:4860:4860::8888", "2001:200::1"]) {
      expect(isPublicAddress(address), address).toBe(true);
      expect(host(`https://[${address}]/`), address).toBe(address);
    }
  });

  it("allows names in any script, as the URL parser writes them", () => {
    expect(host("https://bücher.example/")).toBe("xn--bcher-kva.example");
    expect(host("https://例え.jp/")).toBe("xn--r8jz45g.jp");
  });
});

describe("negative", () => {
  it("refuses private, loopback, link-local, carrier, multicast and reserved IPv4, however it is written", () => {
    const hostile = [
      "127.0.0.1",
      "127.1",
      "0x7f000001",
      "0x7f.1",
      "2130706433",
      "017700000001",
      "0177.0.0.1",
      "0.0.0.0",
      "0",
      "10.1.2.3",
      "172.16.0.1",
      "172.31.255.255",
      "192.168.1.1",
      "169.254.169.254",
      "100.64.0.1",
      "100.127.255.255",
      "192.0.0.1",
      "192.0.2.1",
      "198.18.0.1",
      "198.19.255.255",
      "198.51.100.7",
      "203.0.113.5",
      "224.0.0.1",
      "239.255.255.250",
      "240.0.0.1",
      "255.255.255.255",
    ];
    for (const address of hostile) expect(checkUrl(`http://${address}/`), address).toBeNull();
  });

  it("refuses every IPv6 address outside the public range, and the public range's parts that wrap IPv4", () => {
    const hostile = [
      "::1",
      "::",
      "::ffff:127.0.0.1",
      "::ffff:7f00:1",
      "::ffff:169.254.169.254",
      "::127.0.0.1",
      "64:ff9b::7f00:1",
      "64:ff9b:1::a00:1",
      "100::1",
      "fe80::1",
      "fe80::1%25eth0",
      "fc00::1",
      "fd12:3456::1",
      "ff02::1",
      "2002:7f00:1::",
      "2002:a9fe:a9fe::1",
      "2001:0:4136:e378:8000:63bf:3fff:fdd2",
      "2001:2::1",
      "2001:10::1",
      "2001:db8::1",
      "3fff::1",
      "4000::1",
    ];
    for (const address of hostile) expect(checkUrl(`http://[${address}]/`), address).toBeNull();
  });

  it("refuses local and single-label names, and our own site", () => {
    for (const name of ["localhost", "LOCALHOST.", "intranet", "printer.local", "db.internal", "app.localhost", "nas.home.arpa", "box.lan", "x.corp", "y.private"]) {
      expect(checkUrl(`http://${name}/`), name).toBeNull();
    }
    const rules = { ...DEFAULT_RULES, ownHost: "app.example" };
    expect(checkUrl("https://app.example/x", rules)).toBeNull();
    expect(checkUrl("https://api.app.example/x", rules)).toBeNull();
    expect(checkUrl("https://other.example/x", rules)).not.toBeNull();
  });

  it("refuses other schemes, user names and passwords, and other ports", () => {
    for (const text of [
      "ftp://example.com/",
      "file:///etc/passwd",
      "javascript:alert(1)",
      "data:text/html,<title>x</title>",
      "gopher://example.com/",
      "ws://example.com/",
      "mailto:someone@example.com",
      "http://user@example.com/",
      "http://user:pass@example.com/",
      "http://:pass@example.com/",
      "http://example.com:8080/",
      "https://example.com:80/",
      "http://example.com:443/",
      "http://example.com:22/",
      "http://example.com:0/",
    ]) {
      expect(checkUrl(text), text).toBeNull();
    }
  });

  it("refuses what isn't an address", () => {
    for (const text of ["", " ", "not a url", "http://", "http:///path", "//example.com/", "example.com", "http://exa mple.com/"]) expect(checkUrl(text), JSON.stringify(text)).toBeNull();
  });

  it("refuses anything that isn't an IP address as an address", () => {
    expect(isPublicAddress("example.com")).toBe(false);
    expect(isPublicAddress("")).toBe(false);
    expect(isPublicAddress("8.8.8.8.8")).toBe(false);
  });
});

describe("edge cases", () => {
  it("refuses a name with an empty label, so extra trailing dots can't slip past the name rules", () => {
    for (const text of ["http://localhost../", "http://foo.localhost../", "http://metadata.google.internal../", "http://host.docker.internal../", "http://postgres../", "http://a..example.com/", "http://example.com../"]) {
      expect(host(text), text).toBeNull();
    }
    expect(checkUrl("http://app.example.com../", { ...DEFAULT_RULES, ownHost: "app.example.com" })).toBeNull();
    // One trailing dot is a fully qualified name, and fine.
    expect(host("http://example.com./")).toBe("example.com");
  });

  it("checks the boundaries of each refused IPv4 range", () => {
    for (const [inside, outside] of [
      ["10.255.255.255", "11.0.0.0"],
      ["172.31.255.255", "172.32.0.0"],
      ["172.16.0.0", "172.15.255.255"],
      ["192.168.255.255", "192.169.0.0"],
      ["100.127.255.255", "100.128.0.0"],
      ["100.64.0.0", "100.63.255.255"],
      ["169.254.255.255", "169.255.0.0"],
      ["198.19.255.255", "198.20.0.0"],
      ["223.255.255.255", "224.0.0.0"],
    ]) {
      expect(isPublicAddress(inside!) && isPublicAddress(outside!), `${inside} / ${outside}`).toBe(false);
      expect(isPublicAddress(inside!) || isPublicAddress(outside!), `${inside} / ${outside}`).toBe(true);
    }
    expect(isPublicAddress("223.255.255.255")).toBe(true);
    expect(isPublicAddress("224.0.0.0")).toBe(false);
  });

  it("checks the edges of the public IPv6 range", () => {
    expect(isPublicAddress("1fff:ffff:ffff:ffff:ffff:ffff:ffff:ffff")).toBe(false);
    expect(isPublicAddress("2000::")).toBe(true);
    expect(isPublicAddress("3fff:ffff::1")).toBe(true);
    expect(isPublicAddress("3ffe:ffff:ffff:ffff:ffff:ffff:ffff:ffff")).toBe(true);
    expect(isPublicAddress("4000::")).toBe(false);
    expect(isPublicAddress("2001:1ff:ffff:ffff:ffff:ffff:ffff:ffff")).toBe(false);
    expect(isPublicAddress("2001:200::")).toBe(true);
  });

  it("takes a fully qualified name's last dot, any case, and a very long path", () => {
    expect(host("https://EXAMPLE.com./")).toBe("example.com");
    expect(checkUrl(`https://example.com/${"a".repeat(5_000)}`)?.url.pathname.length).toBe(5_001);
  });

  it("lets a test allow its own port and address, and nothing else", () => {
    const rules = { ports: { "http:": "4999" }, isAllowed: (a: string) => a === "127.0.0.1", ownHost: null };
    expect(checkUrl("http://127.0.0.1:4999/", rules)?.literal).toBe(true);
    expect(checkUrl("http://127.0.0.1/", rules)).toBeNull();
    expect(checkUrl("https://example.com/", rules)).toBeNull();
    expect(USUAL_PORTS["https:"]).toBe("443");
  });
});
