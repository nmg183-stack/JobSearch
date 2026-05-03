import "dotenv/config";
import express from "express";
import axios from "axios";
import cors from "cors";
import multer from "multer";
import FormData from "form-data";

const RAPIDAPI_KEY = process.env.RAPIDAPI_KEY;
const JSEARCH_HOST = "jsearch.p.rapidapi.com";
const upload = multer({ storage: multer.memoryStorage() });

/** Pull cover-letter text from varying RapidAPI / provider JSON shapes */
function extractCoverLetterText(payload) {
  if (payload == null) return null;
  if (typeof payload === "string") {
    const t = payload.trim();
    return t.length ? t : null;
  }
  if (typeof payload !== "object") return null;

  if (Array.isArray(payload)) {
    const parts = payload
      .map((item) => extractCoverLetterText(item))
      .filter(Boolean);
    return parts.length ? parts.join("\n\n") : null;
  }

  const candidates = [
    "cover_letter",
    "coverLetter",
    "cover-letter",
    "letter",
    "generated_letter",
    "generatedLetter",
    "generated_cover_letter",
    "generated_text",
    "generatedText",
    "content",
    "text",
    "message",
    "body",
    "output",
    "result",
    "answer",
    "response",
    "data",
  ];

  for (const key of candidates) {
    if (Object.prototype.hasOwnProperty.call(payload, key)) {
      const v = payload[key];
      const got = extractCoverLetterText(v);
      if (got) return got;
    }
  }

  // Nested wrappers: { data: { ... } }, { response: { ... } }
  if (payload.data != null && typeof payload.data === "object") {
    const inner = extractCoverLetterText(payload.data);
    if (inner) return inner;
  }
  if (payload.response != null && typeof payload.response === "object") {
    const inner = extractCoverLetterText(payload.response);
    if (inner) return inner;
  }

  // Single string-ish property not in list (some APIs use arbitrary keys)
  const strings = Object.entries(payload).filter(
    ([, v]) => typeof v === "string" && v.trim().length > 80
  );
  if (strings.length === 1) return strings[0][1].trim();

  return null;
}

const app = express();
app.use(cors());

/**
 * Register multipart route BEFORE express.json / urlencoded so body parsers never
 * touch the raw stream. Missing boundary / wrong Content-Type otherwise leaves
 * req.body undefined and breaks multer + any code expecting req.body.
 */
app.post("/cover-letter", upload.single("cv"), async (req, res) => {
  try {
    if (!RAPIDAPI_KEY) {
      return res.status(500).json({ error: "Missing RAPIDAPI_KEY on server" });
    }

    const body = req.body != null && typeof req.body === "object" ? req.body : {};
    const file = req.file ?? null;

    const job_title = String(body.job_title ?? "");
    const company = String(body.company ?? "");
    const job_description = String(body.job_description ?? "");
    const location = String(body.location ?? "");
    const resume_content = String(body.resume_content ?? "");
    const search_query = String(body.search_query ?? "");
    const search_location = String(body.search_location ?? "");
    const search_country = String(body.search_country ?? "");
    const date_posted_ui = String(body.date_posted ?? "");
    const employment_type_ui = String(body.employment_type ?? "");

    console.log("Received file:", file?.originalname);
    console.log("Received body keys:", Object.keys(body));

    if (!file) {
      return res.status(400).json({
        error:
          "Resume file is required. Upload a .txt file (form field name: cv).",
      });
    }

    const formData = new FormData();

    formData.append("cv", file.buffer, {
      filename: file.originalname,
      contentType: file.mimetype,
      knownLength: file.size,
    });

    formData.append("resume_content", resume_content);
    formData.append("job_description", `${job_title} at ${company}. ${job_description}`);
    const uiSummary = [
      `Job listing location: ${location || "Not specified"}.`,
      `User search — keywords/title: ${search_query || "n/a"}; search location: ${search_location || "n/a"}; country: ${search_country || "n/a"}; date posted filter: ${date_posted_ui || "n/a"}; employment type filter: ${employment_type_ui || "all"}.`,
    ].join(" ");
    formData.append(
      "additional_info",
      `Position: ${job_title} at ${company}. ${uiSummary}`
    );

    console.log("Calling cover letter API with real file...");

    const response = await axios.post(
      "https://ai-resume-and-job-enhancer.p.rapidapi.com/cover-letter-generation",
      formData,
      {
        headers: {
          ...formData.getHeaders(),
          "x-rapidapi-host": "ai-resume-and-job-enhancer.p.rapidapi.com",
          "x-rapidapi-key": RAPIDAPI_KEY,
        },
      }
    );

    console.log("Cover letter API response:", JSON.stringify(response.data).slice(0, 800));

    const coverLetter = extractCoverLetterText(response.data);

    if (!coverLetter) {
      const preview =
        typeof response.data === "object"
          ? JSON.stringify(response.data).slice(0, 1200)
          : String(response.data).slice(0, 1200);
      console.error("Cover letter: unrecognized JSON shape. Preview:", preview);
      return res.status(502).json({
        error:
          "Cover letter API returned JSON we could not map to text. Open RapidAPI → this endpoint → Example Response and compare keys. Common causes: subscription tier, renamed fields, or an error object returned with HTTP 200.",
        rawPreview: preview,
      });
    }

    res.json({ coverLetter });
  } catch (error) {
    if (axios.isAxiosError(error)) {
      const status = error.response?.status ?? 500;
      const data = error.response?.data;
      console.error("Cover letter API failed — status:", status);
      console.error("Cover letter API failed — body:", JSON.stringify(data));
      return res.status(status).json({
        error: `API error ${status}: ${JSON.stringify(data)}`,
      });
    }
    console.error("Cover letter unexpected error:", error);
    res.status(500).json({ error: String(error) });
  }
});

app.use(express.json({ limit: "10mb" }));
app.use(express.urlencoded({ extended: true, limit: "10mb" }));

/** JSearch expects a 2-letter country code (e.g. us), not full names. */
function normalizeCountryForJSearch(value) {
  const raw = String(value ?? "").trim();
  if (!raw) return "us";
  const lower = raw.toLowerCase();
  if (lower === "usa" || lower === "united states" || lower === "united states of america")
    return "us";
  if (lower === "uk" || lower === "united kingdom" || lower === "great britain")
    return "gb";
  if (/^[a-z]{2}$/i.test(raw)) return lower;
  return "us";
}

function buildJSearchQuery({ query, location }) {
  const q = (query ?? "").toString().trim();
  const loc = (location ?? "").toString().trim();
  if (!q && !loc) return "";
  if (q && !loc) return q;
  if (!q && loc) return `jobs in ${loc}`;
  return `${q} jobs in ${loc}`;
}

app.get("/jobs", async (req, res) => {
  try {
    if (!RAPIDAPI_KEY) {
      return res.status(500).json({ error: "Missing RAPIDAPI_KEY on server" });
    }

    const {
      query,
      location,
      page = "1",
      num_pages = "1",
      country = "us",
      date_posted = "all",
      employment_type,
    } = req.query;

    const countryCode = normalizeCountryForJSearch(country);

    const builtQuery = buildJSearchQuery({ query, location });
    if (!builtQuery) {
      return res.status(400).json({ error: "Please provide query and/or location" });
    }

    const params = {
      query: builtQuery,
      page,
      num_pages,
      country: countryCode,
      date_posted,
    };

    if (employment_type && String(employment_type) !== "all") {
      params.employment_types = String(employment_type);
    }

    const response = await axios.get(`https://${JSEARCH_HOST}/search`, {
      params,
      headers: {
        "Content-Type": "application/json",
        "x-rapidapi-host": JSEARCH_HOST,
        "x-rapidapi-key": RAPIDAPI_KEY,
      },
    });

    const rawJobs = response?.data?.data ?? [];
    const jobs = rawJobs.map((j) => ({
      id: j.job_id ?? j.job_apply_link ?? `${j.employer_name ?? ""}-${j.job_title ?? ""}`,
      title: j.job_title ?? "",
      company: j.employer_name ?? "",
      location:
        j.job_city || j.job_state || j.job_country
          ? [j.job_city, j.job_state, j.job_country].filter(Boolean).join(", ")
          : j.job_location ?? "",
      employmentType: j.job_employment_type ?? "",
      postedAt: j.job_posted_at_datetime_utc ?? "",
      description: j.job_description ?? "",
      applyLink: j.job_apply_link ?? j.job_google_link ?? "",
      source: j.job_publisher ?? "",
    }));

    res.json({
      query: {
        query: builtQuery,
        page: Number(page),
        num_pages: Number(num_pages),
        country: countryCode,
        date_posted,
      },
      jobs,
      raw: response.data,
    });
  } catch (error) {
    if (axios.isAxiosError(error)) {
      const status = error.response?.status ?? 500;
      const message = error.response?.data?.message ?? error.message;
      console.error("JSearch request failed:", status, message);
      return res.status(status).json({
        error: "Failed to fetch jobs",
        upstream: { status, message },
      });
    }
    console.error(error);
    res.status(500).json({ error: "Failed to fetch jobs" });
  }
});

app.listen(5000, () => console.log("Server running on port 5000"));
