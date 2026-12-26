#!/bin/sh
# Install the guarded host maintenance (run with sudo from this directory).
set -eu
cd "$(dirname "$0")"
install -m 0755 -o root -g root condor-host-maintenance.py /usr/local/sbin/condor-host-maintenance
install -m 0644 condor-host-maintenance.service condor-host-maintenance.timer \
  condor-host-postboot.service /etc/systemd/system/
install -m 0644 52unattended-upgrades-condor /etc/apt/apt.conf.d/
for t in apt-daily apt-daily-upgrade; do
  install -d -m 0755 /etc/systemd/system/$t.timer.d
  install -m 0644 $t.timer.d/condor.conf /etc/systemd/system/$t.timer.d/
done
install -d -m 0755 /var/lib/condor-host
systemctl daemon-reload
systemctl enable --now condor-host-maintenance.timer
systemctl restart apt-daily.timer apt-daily-upgrade.timer condor-host-maintenance.timer
systemctl enable condor-host-postboot.service
/usr/local/sbin/condor-host-maintenance check --dry-run
