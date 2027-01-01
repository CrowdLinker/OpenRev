#!/bin/bash
# Signs the bundle for Google Play with the upload key, for .github/workflows/google-play.yml. The workflow "Android app" runs
# the same with a key that rehearse makes up, so that a mistake shows there and not on the day of an upload.
#
#   sign-bundle.sh sign unsigned.aab signed.aab   needs UPLOAD_KEY (the key file in Base64) and UPLOAD_KEY_PASSWORD
#   sign-bundle.sh rehearse unsigned.aab
set -euo pipefail
folder=$(mktemp -d); trap 'rm -rf "$folder"' EXIT
umask 077

fail() { echo "::error::$1"; exit 1; }

sign() {
  for name in UPLOAD_KEY UPLOAD_KEY_PASSWORD; do
    if [ -z "${!name:-}" ]; then fail "A secret of the google-play environment is missing: $name"; fi
  done
  tr -d ' \r\n' <<< "$UPLOAD_KEY" | base64 --decode > "$folder/key" 2> /dev/null || fail "UPLOAD_KEY isn't what the guide's command prints."
  # Passwords go through the environment: what's on a command line, every program on the machine can read.
  entries=$(keytool -list -keystore "$folder/key" -storepass:env UPLOAD_KEY_PASSWORD 2> /dev/null) || fail "UPLOAD_KEY_PASSWORD doesn't open UPLOAD_KEY."
  grep -q '^upload,.*PrivateKeyEntry' <<< "$entries" || fail "The key file has no key named upload."
  keytool -exportcert -rfc -alias upload -keystore "$folder/key" -storepass:env UPLOAD_KEY_PASSWORD > "$folder/certificate.pem" 2> /dev/null
  # Google asks for a key that's valid until at least October 22, 2033.
  openssl x509 -in "$folder/certificate.pem" -noout -checkend $(($(date -d 2033-10-23 +%s) - $(date +%s))) > /dev/null || fail "The key expires before October 23, 2033. Google Play doesn't take it."

  jarsigner -keystore "$folder/key" -storepass:env UPLOAD_KEY_PASSWORD -sigalg SHA256withRSA -digestalg SHA-256 -signedjar "$2" "$1" upload > "$folder/log" 2>&1 || {
    cat "$folder/log"
    fail "The bundle wasn't signed."
  }
  # Every file in it must be signed, and with this key.
  jarsigner -verify -verbose "$2" > "$folder/log" 2>&1 && grep -q '^jar verified' "$folder/log" || fail "The signature isn't right."
  if grep -q 'unsigned entries' "$folder/log"; then fail "Parts of the bundle aren't signed."; fi
  expected=$(openssl x509 -in "$folder/certificate.pem" -noout -fingerprint -sha256 | cut -d= -f2)
  keytool -printcert -jarfile "$2" 2> /dev/null | grep -qF "$expected" || fail "The bundle is signed with another key."
  echo "Signed with the upload key whose certificate has the SHA-256 fingerprint $expected"
}

rehearse() {
  export UPLOAD_KEY_PASSWORD="made up, with a space and \$igns"
  keytool -genkeypair -keystore "$folder/made-up.jks" -storepass:env UPLOAD_KEY_PASSWORD -alias upload -keyalg RSA -keysize 4096 -validity 10000 -dname "CN=Nobody" 2> /dev/null
  UPLOAD_KEY=$(base64 "$folder/made-up.jks") sign "$1" "$folder/signed.aab"
  # What must not pass.
  if (UPLOAD_KEY=$(base64 "$folder/made-up.jks") UPLOAD_KEY_PASSWORD=wrong sign "$1" "$folder/no.aab") > /dev/null; then fail "A wrong password passed."; fi
  if (UPLOAD_KEY=nonsense sign "$1" "$folder/no.aab") > /dev/null; then fail "Something that isn't a key passed."; fi
  echo "The rehearsal went well."
}

case "${1:-}" in
  sign) sign "$2" "$3" ;;
  rehearse) rehearse "$2" ;;
  *) fail "sign or rehearse?" ;;
esac
