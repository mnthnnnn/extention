const crypto = require('crypto');

// ── Plan Definitions ───────────────────────────────────────────────────────
const PLANS = {
  '10m':   { label: '10-Min Quick Test', minutes: 10       },
  trial:   { label: '30-Min Trial',      minutes: 30       },
  '1h':    { label: '1-Hour Trial',      minutes: 60       },
  '2h':    { label: '2-Hour Trial',      minutes: 120      },
  '6h':    { label: '6-Hour Trial',      minutes: 360      },
  '12h':   { label: '12-Hour Trial',     minutes: 720      },
  '1d':    { label: '1 Day',             minutes: 1_440    },
  '3d':    { label: '3 Days',            minutes: 4_320    },
  '7d':    { label: '7 Days',            minutes: 10_080   },
  '15d':   { label: '15 Days',           minutes: 21_600   },
  '1m':    { label: '1 Month',           minutes: 43_200   },
  '3m':    { label: '3 Months',          minutes: 129_600  },
  '6m':    { label: '6 Months',          minutes: 259_200  },
  '1y':    { label: '1 Year',            minutes: 525_600  },
  custom:  { label: 'Custom Time',       minutes: null     },
};

// ── Key Generation ─────────────────────────────────────────────────────────
const CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';

function randomSegment(length) {
  const bytes = crypto.randomBytes(length * 2);
  let result = '';
  for (let i = 0; i < bytes.length && result.length < length; i++) {
    const idx = bytes[i] % CHARS.length;
    if (bytes[i] < 256 - (256 % CHARS.length)) {
      result += CHARS[idx];
    }
  }
  while (result.length < length) {
    result += CHARS[crypto.randomBytes(1)[0] % CHARS.length];
  }
  return result;
}

function generateKey() {
  return `MNTHNNNN-${randomSegment(4)}-${randomSegment(4)}-${randomSegment(4)}`;
}

module.exports = { generateKey, PLANS };
