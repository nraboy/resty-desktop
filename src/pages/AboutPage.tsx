import { useEffect, useState, type ReactNode } from "react";
import { getVersion } from "@tauri-apps/api/app";
import { open } from "@tauri-apps/plugin-shell";

const REPOSITORY_URL = "https://github.com/nraboy/resty-desktop";

function ExternalLink({ href, children }: { href: string; children: ReactNode }) {
  return (
    <button onClick={() => open(href)} title={href} className="text-blue-400 hover:underline">
      {children}
    </button>
  );
}

function AboutCard({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="mt-6 bg-gray-900 border border-gray-800 rounded-xl p-5">
      <h2 className="text-sm font-medium text-gray-300 mb-2">{title}</h2>
      <div className="space-y-2 text-sm text-gray-400">{children}</div>
    </div>
  );
}

export default function AboutPage() {
  const [version, setVersion] = useState("");

  useEffect(() => {
    getVersion().then(setVersion).catch(() => {});
  }, []);

  return (
    <div className="p-6">
      <h1 className="text-xl font-semibold text-gray-100">About Resty Desktop</h1>
      <p className="text-sm text-gray-500 mt-0.5">{version && `Version ${version}`}</p>

      <AboutCard title="The project">
        <p>
          Resty Desktop is a desktop client for the{" "}
          <ExternalLink href="https://restic.net">restic</ExternalLink> backup tool: manage
          repositories, run and schedule backups, and browse and restore snapshots without the
          command line.
        </p>
        <p>
          It's open source, licensed under the{" "}
          <ExternalLink href={`${REPOSITORY_URL}/blob/main/LICENSE`}>MIT License</ExternalLink>.
        </p>
        <p>
          Copyright © 2026 Nic Raboy. It comes with no warranty, so verify your backups and test
          restores.
        </p>
      </AboutCard>

      <AboutCard title="Source code">
        <p>Get the code, download releases or contribute on GitHub.</p>
        <div className="flex flex-wrap gap-x-6 gap-y-2">
          <ExternalLink href={REPOSITORY_URL}>GitHub repository</ExternalLink>
          <ExternalLink href={`${REPOSITORY_URL}/releases`}>Releases</ExternalLink>
          <ExternalLink href={`${REPOSITORY_URL}/issues`}>Report a problem</ExternalLink>
        </div>
      </AboutCard>

      <AboutCard title="Maintainer">
        <p>Nic Raboy</p>
        <p>
          Resty Desktop is free and built in spare time. If you find it valuable, please consider
          supporting its development.
        </p>
        <div className="flex flex-wrap gap-x-6 gap-y-2">
          <ExternalLink href="https://github.com/nraboy">GitHub profile</ExternalLink>
          <ExternalLink href="https://www.nraboy.com">Website</ExternalLink>
          <ExternalLink href="https://github.com/sponsors/nraboy">Sponsor on GitHub</ExternalLink>
          <ExternalLink href="https://paypal.me/nraboy">PayPal</ExternalLink>
        </div>
      </AboutCard>
    </div>
  );
}
