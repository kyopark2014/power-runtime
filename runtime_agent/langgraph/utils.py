import logging
import sys
import json
import traceback
import boto3
import os

logging.basicConfig(
    level=logging.INFO,  # Default to INFO level
    format='%(filename)s:%(lineno)d | %(message)s',
    handlers=[
        logging.StreamHandler(sys.stderr)
    ]
)
logger = logging.getLogger("utils")

workingDir = os.path.dirname(os.path.abspath(__file__))
config_path = os.path.join(workingDir, "config.json")

SESSION_STORAGE_DIR = os.environ.get(
    "SESSION_STORAGE_DIR",
    "/mnt/workspace"
    if os.path.isdir("/mnt/workspace")
    else os.path.join(workingDir, ".session_storage"),
)


SKILLS_DIR = os.path.join(workingDir, "skills")


# Huge MCP/tool payloads (e.g. raw HTML) overwhelm non-blocking stdout and SSE.
LOG_TRUNCATE_CHARS = 2_000
STREAM_TRUNCATE_CHARS = 8_000
_TRUNCATE_SUFFIX = "\n...[truncated {omitted} chars]"


def truncate_text(text: object, max_chars: int, *, suffix_template: str = _TRUNCATE_SUFFIX) -> str:
    """Return a string capped at max_chars for safe logging / SSE display."""
    if text is None:
        return ""
    if not isinstance(text, str):
        try:
            text = json.dumps(text, ensure_ascii=False, default=str)
        except TypeError:
            text = str(text)
    if max_chars <= 0 or len(text) <= max_chars:
        return text
    omitted = len(text) - max_chars
    suffix = suffix_template.format(omitted=omitted)
    keep = max(0, max_chars - len(suffix))
    return text[:keep] + suffix


def truncate_for_log(text: object, max_chars: int = LOG_TRUNCATE_CHARS) -> str:
    return truncate_text(text, max_chars)


def truncate_for_stream(text: object, max_chars: int = STREAM_TRUNCATE_CHARS) -> str:
    return truncate_text(text, max_chars)



def sanitize_user_path_segment(user_id: str | None) -> str | None:
    """Return a safe single path segment for per-user workspace folders, or None.

    Email logins use the local-part only in storage paths (``user@domain`` → ``user``).
    """
    if not user_id:
        return None
    segment = str(user_id).strip()
    segment = (
        segment.replace("/", "_").replace("\\", "_").replace("..", "_").lower()
    )
    return segment or None


def get_user_artifacts_dir(user_id: str | None) -> str:
    """Absolute path to {SESSION_STORAGE_DIR}/{user_id}/artifacts (does not create)."""
    segment = sanitize_user_path_segment(user_id) or "default"
    return os.path.join(SESSION_STORAGE_DIR, segment, "artifacts")


# Directories already created in this process. The workspace is an S3 Files mount, so each
# makedirs costs ~0.2-0.5s even when the directory exists; langgraph_agent and skill both
# prepare the same paths per request, so only the first call touches the filesystem.
_ensured_dirs: set[str] = set()


def _ensure_dir_once(path: str) -> bool:
    """Create ``path`` unless it was already ensured. Returns True when it did the work."""
    if path in _ensured_dirs:
        return False  # no stat either: on the mount any filesystem call is a round trip
    os.makedirs(path, exist_ok=True)
    _ensured_dirs.add(path)
    return True


def ensure_user_artifacts_dir(user_id: str | None) -> str:
    """Create {SESSION_STORAGE_DIR}/{user_id}/artifacts if needed and return it."""
    artifacts_dir = get_user_artifacts_dir(user_id)
    if _ensure_dir_once(artifacts_dir):
        logger.info("user artifacts dir ready: %s", artifacts_dir)
    return artifacts_dir


def get_user_skills_dir(user_id: str | None) -> str:
    """Absolute path to {SESSION_STORAGE_DIR}/{user_id}/skills (does not create)."""
    segment = sanitize_user_path_segment(user_id) or "default"
    return os.path.join(SESSION_STORAGE_DIR, segment, "skills")


def ensure_user_skills_dir(user_id: str | None) -> str:
    """Create {SESSION_STORAGE_DIR}/{user_id}/skills if needed and return it."""
    skills_dir = get_user_skills_dir(user_id)
    if _ensure_dir_once(skills_dir):
        logger.info("user skills dir ready: %s", skills_dir)
    return skills_dir


def get_user_skills_list_path(user_id: str | None) -> str:
    """Absolute path to {SESSION_STORAGE_DIR}/{user_id}/skills.list (does not create)."""
    segment = sanitize_user_path_segment(user_id) or "default"
    return os.path.join(SESSION_STORAGE_DIR, segment, "skills.list")


def list_skill_dir_names(skills_dir: str) -> list[str]:
    """Return subdirectory names that contain SKILL.md under skills_dir."""
    if not os.path.isdir(skills_dir):
        return []
    names: list[str] = []
    try:
        entries = sorted(os.listdir(skills_dir))
    except OSError as e:
        logger.warning("Failed to list skills directory %s: %s", skills_dir, e)
        return []
    for entry in entries:
        if os.path.isfile(os.path.join(skills_dir, entry, "SKILL.md")):
            names.append(entry)
    return names


def load_skills_list_file(path: str) -> list[str]:
    """Load skill names from a skills.list file (ignore blanks/comments)."""
    try:
        with open(path, "r", encoding="utf-8") as f:
            return [
                line.strip()
                for line in f
                if line.strip() and not line.strip().startswith("#")
            ]
    except FileNotFoundError:
        return []
    except OSError as e:
        logger.warning("Failed to read skills.list %s: %s", path, e)
        return []


def builtin_skill_names() -> list[str]:
    """Builtin skill names discovered by scanning SKILLS_DIR for SKILL.md."""
    return list_skill_dir_names(SKILLS_DIR)


def _merged_skill_names(user_id: str | None) -> list[str]:
    """Builtin skills/ dirs + per-user skill-creator skills (deduped, stable order)."""
    merged: list[str] = []
    seen: set[str] = set()
    for name in builtin_skill_names() + list_skill_dir_names(get_user_skills_dir(user_id)):
        if name not in seen:
            merged.append(name)
            seen.add(name)
    return merged


def write_user_skills_list(user_id: str | None, names: list[str] | None = None) -> str:
    """Write {SESSION_STORAGE_DIR}/{user_id}/skills.list and return its path."""
    ensure_user_skills_dir(user_id)
    path = get_user_skills_list_path(user_id)
    os.makedirs(os.path.dirname(path), exist_ok=True)
    merged = names if names is not None else _merged_skill_names(user_id)
    with open(path, "w", encoding="utf-8") as f:
        f.write("\n".join(merged) + ("\n" if merged else ""))
    logger.info("wrote user skills.list (%d skills) -> %s", len(merged), path)
    return path


def ensure_user_skills_list(user_id: str | None) -> str:
    """Sync {SESSION_STORAGE_DIR}/{user_id}/skills.list to builtin + user skills.

    Builtin names come from scanning ``skills/`` (SKILL.md dirs). User-created
    skills come from ``{user_id}/skills/``. Rewrite when the list drifts.
    """
    ensure_user_skills_dir(user_id)
    path = get_user_skills_list_path(user_id)
    desired = _merged_skill_names(user_id)
    existing = load_skills_list_file(path) if os.path.isfile(path) else []
    if existing == desired:
        logger.info(
            "user skills.list up to date (%d skills) -> %s",
            len(existing),
            path,
        )
        return path
    return write_user_skills_list(user_id, desired)


def update_user_skills_list(user_id: str | None) -> str:
    """Refresh {SESSION_STORAGE_DIR}/{user_id}/skills.list from skills dirs."""
    return write_user_skills_list(user_id)


def load_config():
    config = None

    try: 
        with open(config_path, "r", encoding="utf-8") as f:
            config = json.load(f)
    except Exception as e:
        logger.error(f"Error loading config: {e}")
        config = {}

        session = boto3.Session()
        region = session.region_name
        config['region'] = region
        config['projectName'] = "power-runtime"
        
        sts = boto3.client("sts")
        response = sts.get_caller_identity()
        accountId = response["Account"]
        config['accountId'] = accountId
        
        with open(config_path, "w", encoding="utf-8") as f:
            json.dump(config, f, indent=2)    
    return config

config = load_config()

accountId = config.get('accountId')
if not accountId:
    sts = boto3.client("sts")
    response = sts.get_caller_identity()
    accountId = response["Account"]
    config['accountId'] = accountId
    with open(config_path, "w", encoding="utf-8") as f:
        json.dump(config, f, indent=2)

bedrock_region = config.get('region', 'us-west-2')
logger.info(f"bedrock_region: {bedrock_region}")
projectName = config.get('projectName', 'power-runtime')
logger.info(f"projectName: {projectName}")

def get_contents_type(file_name):
    if file_name.lower().endswith((".jpg", ".jpeg")):
        content_type = "image/jpeg"
    elif file_name.lower().endswith((".pdf")):
        content_type = "application/pdf"
    elif file_name.lower().endswith((".txt")):
        content_type = "text/plain"
    elif file_name.lower().endswith((".csv")):
        content_type = "text/csv"
    elif file_name.lower().endswith((".ppt", ".pptx")):
        content_type = "application/vnd.ms-powerpoint"
    elif file_name.lower().endswith((".doc", ".docx")):
        content_type = "application/msword"
    elif file_name.lower().endswith((".xls")):
        content_type = "application/vnd.ms-excel"
    elif file_name.lower().endswith((".py")):
        content_type = "text/x-python"
    elif file_name.lower().endswith((".js")):
        content_type = "application/javascript"
    elif file_name.lower().endswith((".md")):
        content_type = "text/markdown"
    elif file_name.lower().endswith((".png")):
        content_type = "image/png"
    elif file_name.lower().endswith((".html", ".htm")):
        content_type = "text/html; charset=utf-8"
    else:
        content_type = "no info"    
    return content_type

# api key to use Tavily Search
def _load_tavily_api_key(app_config: dict) -> str:
    """Load Tavily API key from config.json or Secrets Manager."""
    key = app_config.get("tavily_api_key", "")
    if key:
        return key

    region = app_config.get("region", "us-west-2")
    secret_names = []
    if app_config.get("knowledge_base_name"):
        secret_names.append(f"tavilyapikey-{app_config['knowledge_base_name']}")
    if app_config.get("projectName"):
        secret_names.append(f"tavilyapikey-{app_config['projectName']}")

    secrets_client = boto3.client("secretsmanager", region_name=region)
    for secret_name in dict.fromkeys(secret_names):
        try:
            response = secrets_client.get_secret_value(SecretId=secret_name)
            secret_data = json.loads(response["SecretString"])
            key = secret_data.get("tavily_api_key", "")
            if key:
                logger.info(f"tavily_key loaded from Secrets Manager: {secret_name}")
                return key
        except Exception as e:
            logger.debug(f"Could not load Tavily secret {secret_name}: {e}")
    return ""


tavily_key = _load_tavily_api_key(config)
if tavily_key:
    os.environ["TAVILY_API_KEY"] = tavily_key
    logger.info("tavily_key is configured")
else:
    logger.info("tavily_key is not set.")
