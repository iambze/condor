#!/bin/sh
# Install the guarded host maintenance (run with sudo from this directory).
set -eu
cd "$(dirname "$0")"
install -m 0755 -o root -g root condor-host-maintenance.py /usr/local/sbin/condor-host-maintenance
install -m 0644 condor-host-maintenance.service condor-host-maintenance.timer \
  condor-host-postboot.service /etc/systemd/system/
install -m 0644 52unattended-upgrades-condor /etc/apt/apt.conf.d/
install -d -m 0755 /var/lib/condor-host
systemctl daemon-reload
systemctl enable --now condor-host-maintenance.timer
systemctl enable condor-host-postboot.service
/usr/local/sbin/condor-host-maintenance check --dry-run
