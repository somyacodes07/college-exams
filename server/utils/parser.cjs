const fs = require('fs');
const path = require('path');

/**
 * Extracts the direct CSV download link from a Google Sheets URL.
 * Supports standard sharing links and works with specific gid sheets.
 */
function getCsvUrl(sheetUrl) {
  if (!sheetUrl) return null;
  const trimmed = sheetUrl.trim();
  const idMatch = trimmed.match(/\/d\/([a-zA-Z0-9-_]+)/);
  if (!idMatch) return trimmed; // If it's already a direct link or not standard, return as is
  
  const spreadsheetId = idMatch[1];
  let exportUrl = `https://docs.google.com/spreadsheets/d/${spreadsheetId}/export?format=csv`;
  
  // Extract gid (tab identifier) if present
  const gidMatch = trimmed.match(/[#&?]gid=([0-9]+)/);
  if (gidMatch) {
    exportUrl += `&gid=${gidMatch[1]}`;
  }
  return exportUrl;
}

/**
 * Fetches the CSV content from a URL.
 * Throws a helpful error if the sheet is private (returns HTML).
 */
async function fetchCsvText(url) {
  // SSRF Protection: restrict requests to Google Sheets domains
  try {
    const parsedUrl = new URL(url);
    if (parsedUrl.hostname !== 'docs.google.com' && parsedUrl.hostname !== 'google.com' && !parsedUrl.hostname.endsWith('.google.com')) {
      throw new Error('SSRF Protection: Only Google Sheets links are allowed.');
    }
  } catch (err) {
    throw new Error('SSRF Protection: Invalid URL structure.');
  }

  const res = await fetch(url);
  if (!res.ok) {
    throw new Error(`Failed to download spreadsheet (HTTP ${res.status}). Verify the URL.`);
  }
  const text = await res.text();
  
  // If Google Sheets returns a login/redirection HTML page, it means it's private.
  if (text.trim().startsWith('<!doctype html>') || text.includes('google-signin') || text.includes('Service Login')) {
    throw new Error('Google Sheet is private. Please share the Google Sheet as "Anyone with the link can view" (Viewer role is sufficient).');
  }
  return text;
}

/**
 * Parses a single CSV line, handling quotes, double-quotes and commas.
 */
function parseCsvLine(line) {
  const result = [];
  let current = '';
  let inQuotes = false;

  for (let i = 0; i < line.length; i++) {
    const char = line[i];
    if (char === '"') {
      if (inQuotes && line[i + 1] === '"') {
        current += '"';
        i++; // skip escaped quote
      } else {
        inQuotes = !inQuotes;
      }
    } else if (char === ',' && !inQuotes) {
      result.push(current.trim());
      current = '';
    } else {
      current += char;
    }
  }
  result.push(current.trim());
  return result.map(field => field.replace(/^"|"$/g, '').trim());
}

/**
 * Splits text into lines and filters out empty lines.
 */
function getLines(text) {
  return text.split(/\r?\n/).filter(line => line.trim() !== '');
}

/**
 * Tidies a student name: trims, collapses spaces, capitalises words typed in
 * all lowercase ("sairaj jadhav" -> "Sairaj Jadhav") and fixes stray caps
 * ("NIdhish" -> "Nidhish"). Words already in normal/mixed case are kept.
 */
function tidyName(name) {
  return String(name || '')
    .replace(/\u00A0/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .split(' ')
    .map((w) => {
      if (/^[a-z][a-z'.-]*$/.test(w)) return w[0].toUpperCase() + w.slice(1);
      if (/^[A-Z]{2}[a-z]{2,}$/.test(w)) return w[0] + w.slice(1).toLowerCase();
      return w;
    })
    .join(' ');
}

/**
 * Maps student names to roll numbers from Mapping CSV.
 */
function parseMapping(csvText) {
  const lines = getLines(csvText);
  if (lines.length === 0) throw new Error('Mapping CSV file is empty');

  // Auto-scan for header row (up to 5 lines). A row holding a roll number is
  // data, not a header, even if it has words like "Student 1" in it.
  const looksLikeRoll = (c) => /^\s*\d{9,}\s*$/.test(c || '');
  let headerRowIdx = -1;
  for (let i = 0; i < Math.min(lines.length, 5); i++) {
    const row = parseCsvLine(lines[i]);
    if (row.some(looksLikeRoll)) continue;
    if (row.some(c => {
      const l = c.toLowerCase();
      return l.includes('roll') || l.includes('urn') || l.includes('name') || l.includes('student') || l.includes('id');
    })) {
      headerRowIdx = i;
      break;
    }
  }

  const headers = headerRowIdx === -1 ? [] : parseCsvLine(lines[headerRowIdx]);
  let rollColIdx = headers.findIndex(c => {
    const l = c.toLowerCase();
    return l.includes('roll') || l.includes('id') || l.includes('urn');
  });
  let nameColIdx = headers.findIndex(c => {
    const l = c.toLowerCase();
    return l.includes('name') || l.includes('student');
  });
  let cohortColIdx = headers.findIndex(c => {
    const l = c.toLowerCase();
    return l.includes('cohort');
  });

  const dataRows = lines.slice(headerRowIdx + 1).map(parseCsvLine);
  if (rollColIdx === -1) {
    const width = Math.max(0, ...dataRows.slice(0, 50).map(r => r.length));
    let best = 0;
    for (let c = 0; c < width; c++) {
      const hits = dataRows.slice(0, 50).filter(r => looksLikeRoll(r[c])).length;
      if (hits > best) { best = hits; rollColIdx = c; }
    }
    if (rollColIdx === -1) rollColIdx = 0;
  }

  // Pick the column with the most real-looking names. Placeholder labels like
  // "Student 12" or serial numbers lose to a column with actual names.
  const nameScore = (c) => dataRows.slice(0, 50).filter(r => {
    const v = (r[c] || '').trim();
    return /[a-z]{2,}/i.test(v) && !/^student\s*\d+$/i.test(v) && !looksLikeRoll(v);
  }).length;
  if (nameColIdx === -1 || nameScore(nameColIdx) < dataRows.slice(0, 50).length / 2) {
    const width = Math.max(0, ...dataRows.slice(0, 50).map(r => r.length));
    let best = nameColIdx === -1 ? -1 : nameScore(nameColIdx);
    for (let c = 0; c < width; c++) {
      if (c === rollColIdx || c === cohortColIdx) continue;
      const s = nameScore(c);
      if (s > best) { best = s; nameColIdx = c; }
    }
    if (nameColIdx === -1) nameColIdx = 1;
  }

  const students = new Map();
  for (let i = headerRowIdx + 1; i < lines.length; i++) {
    const cols = parseCsvLine(lines[i]);
    if (cols.length > Math.max(rollColIdx, nameColIdx)) {
      const rollNo = cols[rollColIdx].trim();
      const name = tidyName(cols[nameColIdx]);
      const cohort = (cohortColIdx !== -1 && cols[cohortColIdx]) ? cols[cohortColIdx].trim() : '';
      
      const isHeaderLabel = rollNo.toLowerCase().includes('roll') || 
                            rollNo.toLowerCase().includes('sr. no') || 
                            rollNo.toLowerCase().includes('urn') ||
                            rollNo.toLowerCase().includes('id');

      if (rollNo && name && rollNo !== '__proto__' && rollNo !== 'constructor' && !isHeaderLabel) {
        students.set(rollNo, {
          rollNo,
          name,
          cohort,
          theory: [],
          practical: []
        });
      }
    }
  }
  return students;
}

/**
 * Shortens and standardizes subject names for consistency.
 */
function cleanSubjectName(subject) {
  if (!subject) return '';
  const clean = subject.replace(/\s+/g, ' ').trim();
  
  if (/dsa\s*3/i.test(clean)) {
    return 'DSA 3';
  }
  if (/software testing|stqa/i.test(clean)) {
    return 'STQA';
  }
  if (/amazon web service|aws|gcp/i.test(clean)) {
    return 'AWS';
  }
  if (/devops/i.test(clean)) {
    return 'DevOps';
  }
  if (/system design/i.test(clean)) {
    return 'System Design';
  }
  return clean;
}

/**
 * Normalizes time strings by replacing unicode dashes with hyphens and ensuring uniform spacing.
 */
function normalizeTimeString(timeStr) {
  if (!timeStr) return '';
  return timeStr
    .replace(/[\u2013\u2014]/g, '-')
    .replace(/\s*-\s*/g, ' - ')
    .replace(/(\d)\s*(AM|PM)/gi, '$1 $2')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Parses and maps Theory CSV schedules to student profiles.
 */
function parseTheory(csvText, students, markers = {}) {
  const lines = getLines(csvText);
  if (lines.length === 0) return;

  let headerRowIdx = markers.headerRow !== undefined ? markers.headerRow : 2;

  // Auto-scan if header row is not specified
  if (markers.headerRow === undefined) {
    for (let i = 0; i < Math.min(lines.length, 5); i++) {
      const row = parseCsvLine(lines[i]);
      if (row.some(c => c.toLowerCase().includes('subject') || c.toLowerCase().includes('roll'))) {
        headerRowIdx = i;
        break;
      }
    }
  }

  if (headerRowIdx >= lines.length) headerRowIdx = 0;

  const headers = parseCsvLine(lines[headerRowIdx]);
  
  let dateIdx = markers.dateIndex !== undefined ? markers.dateIndex : headers.findIndex(c => c.toLowerCase().includes('date') || c.toLowerCase().includes('day'));
  let subjectIdx = markers.subjectIndex !== undefined ? markers.subjectIndex : headers.findIndex(c => {
    const l = c.toLowerCase().trim();
    return l === 'subject' || l === 'course' || l === 'paper';
  });
  if (subjectIdx === -1) {
    subjectIdx = headers.findIndex(c => c.toLowerCase().includes('subject') && !c.toLowerCase().includes('code'));
  }
  let timeIdx = markers.timeIndex !== undefined ? markers.timeIndex : headers.findIndex(c => c.toLowerCase().includes('time') || c.toLowerCase().includes('slot') || c.toLowerCase().includes('session'));
  let locationIdx = markers.locationIndex !== undefined ? markers.locationIndex : headers.findIndex(c => c.toLowerCase().includes('location') || c.toLowerCase().includes('class') || c.toLowerCase().includes('room') || c.toLowerCase().includes('venue'));
  let rollIdx = markers.rollIndex !== undefined ? markers.rollIndex : headers.findIndex(c => c.toLowerCase().includes('roll') || c.toLowerCase().includes('student') || c.toLowerCase().includes('range'));
  let modeIdx = headers.findIndex(c => c.toLowerCase().includes('mode') || c.toLowerCase().includes('type'));

  if (dateIdx === -1) dateIdx = 0;
  if (subjectIdx === -1) subjectIdx = 1;
  if (modeIdx === -1) modeIdx = 2;
  if (timeIdx === -1) timeIdx = 3;
  if (rollIdx === -1) rollIdx = 4;
  if (locationIdx === -1) locationIdx = 6;

  // Identify any non-standard columns to save as dynamic keys
  const standardIndices = [dateIdx, subjectIdx, timeIdx, locationIdx, rollIdx];
  if (modeIdx !== -1) standardIndices.push(modeIdx);
  
  const extraFields = [];
  headers.forEach((h, idx) => {
    if (!standardIndices.includes(idx) && h.trim().length > 0) {
      const key = h.replace(/[^a-zA-Z0-9 ]/g, '').trim().toLowerCase().replace(/ (\w)/g, (_, c) => c.toUpperCase());
      extraFields.push({ index: idx, key });
    }
  });

  let currentDate = '';
  let currentSubject = '';
  let currentTime = '';
  let currentLocation = '';

  for (let i = headerRowIdx + 1; i < lines.length; i++) {
    const cols = parseCsvLine(lines[i]);
    
    // Ensure we have at least the columns up to the roll field (required for mapping)
    const requiredIdx = Math.max(subjectIdx, timeIdx, rollIdx);
    if (cols.length < requiredIdx + 1) continue;

    const dateVal = cols[dateIdx] || '';
    const subjVal = cols[subjectIdx] || '';
    const timeVal = cols[timeIdx] || '';
    const locVal = cols[locationIdx] || '';
    const rollField = cols[rollIdx] || '';

    // Skip sub-header rows stacked inside the CSV
    if (dateVal.toLowerCase().trim() === 'date' || subjVal.toLowerCase().trim() === 'subject' || rollField.toLowerCase().trim() === 'roll number') {
      continue;
    }

    if (dateVal) currentDate = dateVal;
    
    // Reset carried over location when a new subject begins to prevent leakage
    if (subjVal) {
      currentSubject = subjVal;
      currentLocation = '';
    }
    
    if (timeVal) currentTime = normalizeTimeString(timeVal);
    if (locVal) currentLocation = locVal;

    if (!rollField) continue;

    let subject = currentSubject;
    if (subject.startsWith('Aptitude - I - DILR')) {
      const mode = modeIdx !== -1 && cols[modeIdx] ? cols[modeIdx].trim() : '';
      if (mode.toLowerCase().includes('mcq')) {
        subject = 'Aptitude - I - DILR (MCQ)';
      } else {
        subject = 'Aptitude - I - DILR (Theory)';
      }
    } else {
      subject = cleanSubjectName(subject);
    }

    // Capture additional headers as dynamic keys
    const extraData = {};
    extraFields.forEach(f => {
      if (cols[f.index]) {
        extraData[f.key] = cols[f.index];
      }
    });

    const parts = rollField.split(',').map(p => p.trim());
    parts.forEach(part => {
      const rangeSeparator = part.includes(' to ') ? ' to ' : 
                             part.includes('-') ? '-' : 
                             part.includes('–') ? '–' : 
                             part.includes('—') ? '—' : null;
      if (rangeSeparator) {
        const rollParts = part.split(rangeSeparator);
        if (rollParts.length < 2) return;
        try {
          const startRoll = BigInt(rollParts[0].trim());
          const endRoll = BigInt(rollParts[1].trim());

          Array.from(students.values()).forEach(student => {
            try {
              const studentRoll = BigInt(student.rollNo);
              if (studentRoll >= startRoll && studentRoll <= endRoll) {
                const isDupTheory = student.theory.some(t => t.subject === subject && t.date === currentDate);
                if (!isDupTheory) {
                  student.theory.push({
                    date: currentDate,
                    subject,
                    time: currentTime,
                    location: currentLocation || 'TBD',
                    type: 'Theory',
                    ...extraData
                  });
                }
              }
            } catch (e) {}
          });
        } catch (e) {}
      } else {
        try {
          const singleRoll = BigInt(part);
          Array.from(students.values()).forEach(student => {
            try {
              if (BigInt(student.rollNo) === singleRoll) {
                const isDupTheory = student.theory.some(t => t.subject === subject && t.date === currentDate);
                if (!isDupTheory) {
                  student.theory.push({
                    date: currentDate,
                    subject,
                    time: currentTime,
                    location: currentLocation || 'TBD',
                    type: 'Theory',
                    ...extraData
                  });
                }
              }
            } catch (e) {}
          });
        } catch (e) {}
      }
    });
  }
}

/**
 * Normalizes a student name for robust matching.
 */
function normalizeName(n) {
  return (n || '')
    .replace(/\u00A0/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

/**
 * Advanced matcher for practical student names against mapped students.
 * Handles middle names, slash variants, minor spelling variations, and spacing differences.
 */
function findMatchingStudent(studentName, students) {
  if (!studentName) return null;
  const normName = normalizeName(studentName);
  if (!normName || normName === 'na' || normName === 'break') return null;

  const studentList = Array.from(students.values());

  // 1. Direct exact match
  for (const s of studentList) {
    if (normalizeName(s.name) === normName) return s;
  }

  // 2. Variants (slash-separated e.g. "Zayed Siddiqi / Zayed Siddiqi")
  const nameVariants = studentName.includes('/')
    ? studentName.split('/').map(normalizeName).filter(p => p.length > 2)
    : [normName];
  for (const s of studentList) {
    const sNorm = normalizeName(s.name);
    if (nameVariants.includes(sNorm)) return s;
  }

  // 3. First + Last name token matching (handles missing/extra middle names)
  const tokenize = (n) => normalizeName(n).split(' ').filter(Boolean);
  const prTokens = tokenize(studentName);
  if (prTokens.length >= 2) {
    const first = prTokens[0];
    const last = prTokens[prTokens.length - 1];

    // Candidates where first and last name match exactly
    const flCandidates = studentList.filter(s => {
      const sTokens = tokenize(s.name);
      return sTokens.length >= 2 && sTokens[0] === first && sTokens[sTokens.length - 1] === last;
    });
    if (flCandidates.length === 1) return flCandidates[0];

    // Token subset: all practical tokens in student name or vice versa
    const subsetCandidates = studentList.filter(s => {
      const sTokens = tokenize(s.name);
      const prInS = prTokens.every(t => sTokens.includes(t));
      const sInPr = sTokens.every(t => prTokens.includes(t));
      return prInS || sInPr;
    });
    if (subsetCandidates.length === 1) return subsetCandidates[0];
  }

  // 4. Compact alphanumeric & typo match (handles "Rudhra yadav" vs "Rudra yadav", "SekharKundu" vs "Sekhar Kundu")
  const normalizeKey = (n) => normalizeName(n).replace(/[^a-z0-9]/g, '').replace(/h/g, '');
  const targetKey = normalizeKey(studentName);
  if (targetKey.length > 3) {
    const keyCandidates = studentList.filter(s => normalizeKey(s.name) === targetKey);
    if (keyCandidates.length === 1) return keyCandidates[0];
  }

  return null;
}

/**
 * Parses and maps Practical (viva grid) CSV to student profiles.
 */
function parsePractical(csvText, students, markers = {}) {
  const lines = getLines(csvText);
  if (lines.length === 0) return;

  const dayRowMarker = markers.dayRowIdentifier || 'Day';
  const panelMarker = markers.panelRowIdentifier || 'Slot No.';
  const timeMarker = markers.timeRowIdentifier || 'Time';
  const venueMarker = markers.venueRowIdentifier || 'Venue';

  let currentDate = '';
  const subjectMap = new Map();
  const venueMap = new Map();
  const tempPanels = new Map();

  function parsePanelHeader(header) {
    let subject = '';
    let professor = '';
    let panel = '';
    let venue = '';

    const cleanHeader = header.replace(/\s+/g, ' ').trim();
    const match = cleanHeader.match(/^(Panel\s*\d+|Batch\s*\d+)(?:\s*\((.*?)\))?\s*-\s*(.*)$/i);
    if (match) {
      panel = match[1].trim();
      professor = match[2] ? match[2].trim() : '';
      subject = match[3] ? match[3].trim() : '';
    } else {
      const parts = cleanHeader.split(' - ');
      if (parts.length > 1) {
        const secondPart = parts.slice(1).join(' - ').trim();
        if (/^(Panel|Batch)\s*\d+/i.test(secondPart)) {
          subject = parts[0].trim();
          panel = secondPart;
        } else if (/^(Room|Lab|LH|Hall|Auditorium|Class)\b/i.test(secondPart)) {
          subject = parts[0].trim();
          venue = secondPart;
        } else {
          subject = cleanHeader;
          panel = 'Unknown';
        }
      } else {
        subject = cleanHeader;
        panel = 'Unknown';
      }
    }
    return { subject, panel, professor, venue };
  }

  for (let i = 0; i < lines.length; i++) {
    const row = parseCsvLine(lines[i]);
    if (!row || row.length === 0) continue;

    // 1. Detect Date Row
    const dateCell = (row[0] && row[0].includes(dayRowMarker)) ? row[0] 
                   : (row[1] && row[1].includes(dayRowMarker) ? row[1] : null);
    if (dateCell) {
      currentDate = dateCell.trim();
      venueMap.clear();
      subjectMap.clear();
      // Retain tempPanels across days when subsequent day panel rows don't repeat panel names
      continue;
    }

    const isPanelRow = Boolean(row[0] && row[0].includes(panelMarker));
    const isVenueRow = !isPanelRow && Boolean((row[0] && row[0].includes(venueMarker)) || (row[1] && row[1].includes(venueMarker)));

    // 2. Detect Venue Row (only if genuinely a venue row)
    if (isVenueRow) {
      row.forEach((cell, idx) => {
        if (idx >= 2 && cell && cell.trim() !== '' && cell.trim() !== 'NA') {
          venueMap.set(idx, cell.trim());
        }
      });
      continue;
    }

    // 3. Detect Panel/Slot Row
    if (isPanelRow) {
      row.forEach((cell, idx) => {
        if (idx >= 2 && cell && cell.trim()) {
          tempPanels.set(idx, cell.trim());
        }
      });
      continue;
    }

    // 4. Detect Time/Subject Row
    if (row[1] && row[1].includes(timeMarker)) {
      row.forEach((cell, idx) => {
        if (idx >= 2 && cell) {
          const parsed = parsePanelHeader(cell);
          const panelName = tempPanels.get(idx) || parsed.panel || 'Unknown';
          
          if (parsed.venue) {
            venueMap.set(idx, parsed.venue);
          }

          subjectMap.set(idx, {
            subject: parsed.subject,
            panel: panelName,
            professor: parsed.professor
          });
        }
      });
      continue;
    }

    // 5. Process Student Row
    if (!currentDate) continue;
    const time = row[1];
    
    // Validate that it looks like a time row (contains a time range indicator)
    if (!time || (!time.includes('M') && !time.includes('-'))) continue;
    // Ensure slot number exists
    if (!row[0] || (isNaN(parseInt(row[0].trim())) && row[0].trim() !== '')) continue;

    for (let j = 2; j < row.length; j++) {
      const studentName = row[j];
      if (studentName && studentName.length > 2 && studentName !== 'NA' && studentName !== 'Break') {
        let student = findMatchingStudent(studentName, students);

        if (!student) {
          // Student not found in mapping (e.g. unmapped backlog student)
          const cleanName = tidyName(studentName);
          const autoRoll = `EXT-${cleanName.replace(/[^a-zA-Z0-9]/g, '').toUpperCase()}`;
          student = {
            rollNo: autoRoll,
            name: cleanName,
            cohort: '',
            theory: [],
            practical: [],
            batch: ''
          };
          students.set(autoRoll, student);
        }

        const headerInfo = subjectMap.get(j) || { subject: 'Unknown', panel: 'Unknown', professor: '' };
        const baseLocation = venueMap.get(j) || 'TBD';
        const professor = headerInfo.professor || '';
        
        let location = baseLocation;
        if (professor) {
          location = `${baseLocation} (${professor})`;
        }

        const cleanSubj = cleanSubjectName(headerInfo.subject);
        const normTime = normalizeTimeString(time);

        // Prevent duplicate practical exam entries (same subject and date)
        const isDuplicate = student.practical.some(p => p.subject === cleanSubj && p.date === currentDate);
        if (!isDuplicate) {
          student.practical.push({
            date: currentDate,
            subject: cleanSubj,
            panel: headerInfo.panel,
            time: normTime,
            location: location,
            type: 'Practical',
            professor: professor
          });
        }
      }
    }
  }
}

/**
 * Queries Groq API (using Llama 3.3 70B) to detect layout markers from CSV samples.
 */
async function getMarkersWithGroq(mappingCsv, theoryCsv, practicalCsv, apiKey) {
  if (!apiKey) throw new Error('Groq API Key is required for AI-Assisted Sync.');

  const getSample = (csvText) => csvText.split(/\r?\n/).slice(0, 15).join('\n');
  const mappingSample = getSample(mappingCsv);
  const theorySample = getSample(theoryCsv);
  const practicalSample = getSample(practicalCsv);

  const prompt = `
You are a layout structure detection engine for a college scheduling system.
We have three CSVs containing exam schedules:
1. Mapping CSV: Maps roll numbers to student names.
2. Theory Exam CSV: Contains theory exam dates, subjects, time slots, locations, and range of roll numbers.
3. Practical Exam CSV: Contains practical slots in a grid. Rows represent time slots, columns represent panels/exams, and cell values are student names.

Here are samples of the three CSVs:

=== MAPPING CSV SAMPLE ===
${mappingSample}

=== THEORY CSV SAMPLE ===
${theorySample}

=== PRACTICAL CSV SAMPLE ===
${practicalSample}

Analyze the headers and layout structures of these samples.
Identify the correct 0-based column indices and layout patterns to parse them.
Return a JSON object conforming exactly to this structure:
{
  "theory": {
    "headerRow": 2, // Row index (0-based) where headers are defined (e.g. Date, Subject, Time...)
    "dateIndex": 0, // Column index of Date
    "subjectIndex": 1, // Column index of Subject
    "timeIndex": 3, // Column index of Time Slot
    "locationIndex": 6, // Column index of Location/Classroom details
    "rollIndex": 4 // Column index of Roll Range (e.g. "123 to 145")
  },
  "practical": {
    "dayRowIdentifier": "Day", // The substring that identifies a Date/Day row (e.g., "Day" or "Date")
    "panelRowIdentifier": "Slot No.", // The substring identifying the Panel/Slot No row (e.g., "Slot No.")
    "timeRowIdentifier": "Time", // The substring identifying the Time/Subject row (e.g., "Time")
    "venueRowIdentifier": "Venue" // The substring identifying the Venue/Location row (e.g., "Venue")
  }
}

Respond ONLY with a valid JSON object. Do not include any explanation or markdown formatting outside the JSON.
`;

  const response = await fetch('https://api.groq.com/openai/v1/chat/completions', {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${apiKey}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      model: 'llama-3.3-70b-versatile',
      messages: [
        {
          role: 'user',
          content: prompt
        }
      ],
      response_format: { type: 'json_object' },
      temperature: 0.1
    })
  });

  if (!response.ok) {
    const errData = await response.json().catch(() => ({}));
    throw new Error(`Groq API Error: ${errData.error?.message || response.statusText}`);
  }

  const data = await response.json();
  const content = data.choices?.[0]?.message?.content;
  if (!content) {
    throw new Error('Groq did not return any completion content.');
  }

  try {
    return JSON.parse(content.trim());
  } catch (error) {
    console.error('Failed to parse Groq JSON response:', content);
    throw new Error('Groq did not return valid JSON mapping metadata.');
  }
}

/**
 * Dynamically generates student mappings from the practical schedule if mapping is not provided.
 */
function generateDynamicMapping(practicalCsv, batch) {
  const lines = getLines(practicalCsv);
  const names = new Set();
  
  const dayRowMarker = 'Day';
  const panelMarker = 'Slot No.';
  const timeMarker = 'Time';
  const venueMarker = 'Venue';

  for (let i = 0; i < lines.length; i++) {
    const row = parseCsvLine(lines[i]);
    if (!row || row.length === 0) continue;
    
    // Skip date, venue, panel and time slots rows
    const dateCell = (row[0] && row[0].includes(dayRowMarker)) ? row[0] 
                   : (row[1] && row[1].includes(dayRowMarker) ? row[1] : null);
    if (dateCell) continue;
    if ((row[0] && row[0].includes(venueMarker)) || (row[1] && row[1].includes(venueMarker))) continue;
    if (row[0] && row[0].includes(panelMarker)) continue;
    if (row[1] && row[1].includes(timeMarker)) continue;

    const time = row[1];
    if (!time || (!time.includes('M') && !time.includes('-'))) continue;

    for (let j = 2; j < row.length; j++) {
      const cell = row[j];
      if (cell && cell.length > 2 && cell !== 'NA' && cell !== 'Break' && cell !== 'Break (1:15 PM – 2:00 PM)') {
        names.add(cell.replace(/\u00A0/g, ' ').replace(/\s+/g, ' ').trim());
      }
    }
  }

  // Deduce starting roll number based on batch name
  let startRoll = 150096725001n;
  const match = batch.match(/^20?(\d{2})-(\d{2})$/);
  if (match) {
    const entryYear = match[1]; // e.g. "23" or "24"
    startRoll = BigInt(`1500967${entryYear}001`);
  }

  const sortedNames = Array.from(names).sort();
  const students = new Map();
  sortedNames.forEach((name, index) => {
    const rollNo = (startRoll + BigInt(index)).toString();
    students.set(rollNo, {
      rollNo,
      name,
      theory: [],
      practical: []
    });
  });

  return students;
}

/**
 * Specialization tracks. Only subjects that clearly belong to one track count,
 * so common subjects like "AI Tools & Prompt Engineering" or "Machine Learning
 * Fundamentals" never put a whole batch into a track.
 */
const TRACKS = [
  { name: 'Cyber Security', re: /cyber|security|hacking|\bsoc\b|offensive|secure app/i },
  { name: 'AI & Data Science', re: /data science|deep learning|neural network|mlops|model building|ai engineering|feature engin/i },
  { name: 'IoT', re: /\biot\b|internet of things/i },
];

function trackOf(subject) {
  const hits = TRACKS.filter(t => t.re.test(subject || ''));
  return hits.length === 1 ? hits[0].name : '';
}

/**
 * Gives each student a specialization when every track-specific practical they
 * have points to the same track, then drops theory papers from other tracks
 * (roll-number ranges in the theory sheet overlap between tracks).
 */
function applySpecializations(students) {
  students.forEach(student => {
    const tracks = new Set(student.practical.map(p => trackOf(p.subject)).filter(Boolean));
    if (tracks.size === 1 && !student.specialization) student.specialization = [...tracks][0];
    if (!student.specialization) return;
    student.theory = student.theory.filter(t => {
      const tr = trackOf(t.subject);
      return !tr || tr === student.specialization;
    });
  });
}

/**
 * Parses a group project-evaluation sheet (e.g. IoT): side-by-side blocks of
 * Group No | Group Name | Sr | Roll Number | Student Name | Time Slots,
 * with a title row above each block like "Andrew - 7th Dec'26".
 * Returns true if the sheet had this layout.
 */
function parseProjectEvaluation(csvText, students, options = {}) {
  const rows = getLines(csvText).map(parseCsvLine);
  const headerIdx = rows.findIndex(r => r.some(c => /^group no/i.test(c.trim())) && r.some(c => /roll/i.test(c)));
  if (headerIdx === -1) return false;

  const header = rows[headerIdx];
  const starts = header.map((c, i) => (/^group no/i.test(c.trim()) ? i : -1)).filter(i => i !== -1);
  const titleRow = rows.slice(0, headerIdx).find(r => r.some(c => c.trim())) || [];
  const subject = options.subject || 'IoT Project Evaluation';
  const track = trackOf(subject) || options.specialization || '';

  for (const s of starts) {
    const title = (titleRow[s] || '').trim();
    const [evaluator, date] = title.includes(' - ') || title.includes('- ')
      ? title.split(/\s*-\s*/, 2)
      : ['', title];
    const at = (name) => {
      const i = header.findIndex((c, idx) => idx >= s && idx < s + 7 && new RegExp(name, 'i').test(c));
      return i;
    };
    const gNo = s, gName = at('group name'), rollC = at('roll'), nameC = at('student name');
    const timeC = nameC + 1;
    let group = '', groupName = '', time = '';

    for (let r = headerIdx + 1; r < rows.length; r++) {
      const row = rows[r];
      if ((row[gNo] || '').trim()) { group = row[gNo].trim(); groupName = (row[gName] || '').trim(); }
      if ((row[timeC] || '').trim()) time = normalizeTimeString(row[timeC]);
      const roll = (row[rollC] || '').trim();
      if (!/^\d{9,}$/.test(roll)) continue;

      let student = students.get(roll);
      if (!student) {
        student = { rollNo: roll, name: tidyName(row[nameC]), cohort: '', theory: [], practical: [] };
        students.set(roll, student);
      }
      if (track) student.specialization = track;
      if (!student.practical.some(p => p.subject === subject && p.date === date)) {
        student.practical.push({
          date: (date || '').trim(),
          subject,
          time,
          location: 'TBD',
          type: 'Practical',
          panel: [group, groupName].filter(Boolean).join(' · '),
          professor: (evaluator || '').trim(),
        });
      }
    }
  }
  return true;
}

/** Roll number + name pairs listed in a group project-evaluation sheet. */
function readProjectRoster(csvText) {
  const rows = getLines(csvText).map(parseCsvLine);
  const headerIdx = rows.findIndex(r => r.some(c => /^group no/i.test(c.trim())) && r.some(c => /roll/i.test(c)));
  if (headerIdx === -1) return [];
  const header = rows[headerIdx];
  const roster = [];
  header.forEach((c, i) => {
    if (!/roll/i.test(c)) return;
    const nameC = header.findIndex((h, j) => j > i && j <= i + 2 && /name/i.test(h));
    if (nameC === -1) return;
    for (let r = headerIdx + 1; r < rows.length; r++) {
      const roll = (rows[r][i] || '').trim();
      const name = (rows[r][nameC] || '').trim();
      if (/^\d{9,}$/.test(roll) && name) roster.push({ roll, name });
    }
  });
  return roster;
}

function editRatio(a, b) {
  if (a === b) return 1;
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
  }
  return 1 - d[a.length][b.length] / Math.max(a.length, b.length);
}

/**
 * 0..1 similarity between two spellings of one person's name. The first
 * names must agree (allowing typos or a joined surname), then the score is
 * the share of the shorter name's words found in the longer one.
 */
function nameSimilarity(x, y) {
  const toks = (n) => normalizeName(n).split(/[^a-z]+/).filter(t => t.length > 0);
  let a = toks(x), b = toks(y);
  if (!a.length || !b.length) return 0;
  if (a.length > b.length) [a, b] = [b, a];
  const same = (s, t) => s === t || (s.length >= 4 && t.length >= 4 && editRatio(s, t) >= 0.75);
  const joined = (s, i, arr) => i + 1 < arr.length && s === arr[i] + arr[i + 1];

  const firstOk = same(a[0], b[0]) || b[0].startsWith(a[0]) && a[0].length >= 4 || joined(b[0], 0, a) || joined(a[0], 0, b);
  if (!firstOk) return 0;
  let hits = 0;
  for (let i = 0; i < a.length; i++) {
    const t = a[i];
    if (i + 1 < a.length && b.includes(t + a[i + 1])) { hits += 2; i++; continue; }
    if (b.some((u) => same(t, u) || (t.length >= 4 && u.startsWith(t)) || (u.length >= 4 && t.startsWith(u)))) hits++;
    else if (t.length === 1 && b.some(u => u[0] === t)) hits += 0.5;
  }
  return Math.min(1, hits / a.length);
}

/** "BALJEETKAUR RANJEET SINGH" ->"Baljeetkaur Ranjeet Singh" (all-caps names only). */
function titleCaseIfShouting(name) {
  const clean = tidyName(name);
  if (clean !== clean.toUpperCase()) return clean;
  return clean.toLowerCase().replace(/(^|[\s.'-])([a-z])/g, (m, p, ch) => p + ch.toUpperCase());
}

/**
 * Official roll numbers win: when a sheet lists real roll numbers next to
 * names (project evaluations), students matched by name are moved to their
 * real roll number. Fixes batches whose stored roll numbers were guessed.
 * Returns how many students were corrected.
 */
function reconcileRolls(students, roster) {
  if (roster.length === 0) return 0;
  const rosterRolls = new Set(roster.map(r => r.roll));
  const fixed = new Map();
  let moved = 0;

  const claim = (roll, match) => {
    students.delete(match.rollNo);
    if (match.rollNo !== roll) moved++;
    fixed.set(roll, { ...match, rollNo: roll });
  };

  // Pass 1: exact / standard name matching
  const pending = [];
  for (const { roll, name } of roster) {
    if (fixed.has(roll) || pending.some(p => p.roll === roll)) continue;
    const exact = students.get(roll);
    const match = exact && findMatchingStudent(name, new Map([[roll, exact]]))
      ? exact
      : findMatchingStudent(name, students);
    if (match) claim(roll, match);
    else pending.push({ roll, name });
  }

  // Pass 2: spelling variants ("Baljeet Kaur" ~ "Baljeetkaur ... Matharu",
  // "Neha" ~ "Neha Pawar", "Adharsh Yogedra" ~ "Adarsh Yogendra").
  // A pair is used only when it is the single best option for both sides.
  const pairs = [];
  for (const p of pending) {
    for (const s of students.values()) {
      const score = nameSimilarity(p.name, s.name);
      if (score >= 0.66) pairs.push({ p, s, score });
    }
  }
  const unique = (x) => !pairs.some(o => o !== x && o.score === x.score && (o.p === x.p || o.s === x.s));
  pairs.sort((a, b) => b.score - a.score);
  const usedP = new Set();
  const usedS = new Set();
  for (const x of pairs) {
    if (usedP.has(x.p) || usedS.has(x.s) || !unique(x)) continue;
    usedP.add(x.p); usedS.add(x.s);
    claim(x.p.roll, x.s);
  }

  for (const p of pending) {
    if (usedP.has(p)) continue;
    fixed.set(p.roll, { rollNo: p.roll, name: titleCaseIfShouting(p.name), cohort: '', theory: [], practical: [] });
    moved++;
  }

  // Students not in the roster keep their roll number unless a listed
  // student now owns it; those are parked until the college list confirms them.
  for (const s of students.values()) {
    if (rosterRolls.has(s.rollNo)) {
      const parked = `EXT-${s.name.replace(/[^a-zA-Z0-9]/g, '').toUpperCase()}`;
      fixed.set(parked, { ...s, rollNo: parked });
    } else {
      fixed.set(s.rollNo, s);
    }
  }
  students.clear();
  fixed.forEach((v, k) => students.set(k, v));
  return moved;
}

/**
 * Fetches one or more sheet tabs. A link field may hold several links
 * separated by spaces, commas or new lines (e.g. the regular practical tab
 * plus a specialization project-evaluation tab).
 */
async function fetchSheets(urlField) {
  const urls = String(urlField || '').split(/[\s,]+/).filter(u => /^https?:\/\//i.test(u));
  return Promise.all(urls.map(u => fetchCsvText(getCsvUrl(u))));
}

/**
 * Combines Mapping, Theory, and Practical CSV inputs into the student array.
 * Theory and Practical may each be a single CSV string or an array of them.
 */
async function parseCsvData(mappingCsv, theoryCsv, practicalCsv, options = {}) {
  const theoryList = (Array.isArray(theoryCsv) ? theoryCsv : [theoryCsv]).filter(Boolean);
  const practicalAll = (Array.isArray(practicalCsv) ? practicalCsv : [practicalCsv]).filter(Boolean);
  const isProjectSheet = (csv) => /(^|\n|,)\s*group no\b/i.test(csv);
  const projectList = practicalAll.filter(isProjectSheet);
  const practicalList = practicalAll.filter(csv => !isProjectSheet(csv));
  theoryCsv = theoryList[0] || '';
  practicalCsv = practicalList[0] || '';
  let markers = {};

  if (options.useAi && mappingCsv && mappingCsv.trim().length > 0) {
    try {
      console.log('🤖 AI Sync Enabled: Consulting Groq to detect schema structure...');
      markers = await getMarkersWithGroq(mappingCsv, theoryCsv, practicalCsv, options.groqApiKey);
      console.log('🤖 Groq Layout Analysis Results:', JSON.stringify(markers, null, 2));
    } catch (err) {
      console.warn('⚠️ AI Ingestion warning: Groq layout analysis failed. Falling back to Heuristics.', err.message);
    }
  }

  // 1. Process mapping or dynamically generate it
  let students;
  if (!mappingCsv || mappingCsv.trim().length === 0 || mappingCsv.trim() === 'Roll Number,Name of student') {
    // No roll-number sheet: match names against the students already stored
    // for this batch (private DB, works locally and on Vercel). Student data
    // files are no longer in the repo, so local CSVs are only a dev fallback.
    const known = Array.isArray(options.knownStudents) ? options.knownStudents : [];
    const localMapping = path.join(__dirname, `../../csv_data/mapping_${options.batch || '2025-29'}.csv`);
    if (known.length > 0) {
      console.log(`Using ${known.length} existing database students as the roll-number list for batch ${options.batch}...`);
      students = new Map();
      for (const k of known) {
        if (!k || !k.rollNo || !k.name) continue;
        const rollNo = String(k.rollNo);
        students.set(rollNo, { rollNo, name: tidyName(k.name), cohort: k.cohort || '', theory: [], practical: [] });
      }
    } else if (fs.existsSync(localMapping)) {
      console.log(`Using local mapping file for batch ${options.batch}...`);
      students = parseMapping(fs.readFileSync(localMapping, 'utf8'));
    } else {
      // Last resort only: roll numbers are GUESSED from sorted names. Add a
      // roll-number sheet link for the batch to avoid this.
      console.warn(`⚠️ No roll-number list for batch ${options.batch}: generating roll numbers from names (may be wrong).`);
      students = generateDynamicMapping(practicalCsv, options.batch || '2025-29');
    }
  } else {
    students = parseMapping(mappingCsv);
  }
  const corrected = reconcileRolls(students, projectList.flatMap(readProjectRoster));
  if (corrected) console.log(`Corrected ${corrected} roll numbers from the project-evaluation sheet.`);
  console.log(`Parsed ${students.size} students for batch ${options.batch || '2025-29'}.`);

  // 2. Process Theory
  theoryList.forEach(csv => parseTheory(csv, students, markers.theory || {}));
  console.log('Parsed Theory exams successfully.');

  // 3. Process Practical (viva grids, then group project evaluations)
  practicalList.forEach(csv => parsePractical(csv, students, markers.practical || {}));
  projectList.forEach(csv => parseProjectEvaluation(csv, students));
  console.log('Parsed Practical exams successfully.');

  // 4. Specializations (AI & DS / Cyber / IoT) and track-specific theory
  applySpecializations(students);

  // Assign batch attribute to each student
  const batchName = options.batch || '2025-29';
  students.forEach(student => {
    student.batch = batchName;
  });

  return Array.from(students.values());
}

module.exports = {
  tidyName,
  getCsvUrl,
  fetchCsvText,
  fetchSheets,
  trackOf,
  parseCsvData
};
