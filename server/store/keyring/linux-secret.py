"""One operation per isolated process, using the same libsecret as secret-tool.

Only non-secret coordinates are arguments. Read/write key bytes exclusively
through inherited pipes. A successful lookup or removal with no matches exits 3.
"""
import ctypes as c
import re
import sys

P, S, I = c.c_void_p, c.c_char_p, c.c_int
libsecret = c.CDLL("libsecret-1.so.0")
glib = c.CDLL("libglib-2.0.so.0")


def bind(lib, name, result, *args):
    fn = getattr(lib, name)
    fn.argtypes = args
    fn.restype = result
    return fn


table = bind(glib, "g_hash_table_new", P, P, P)
insert = bind(glib, "g_hash_table_insert", I, P, S, S)
length = bind(glib, "g_list_length", c.c_uint, P)
nth = bind(glib, "g_list_nth_data", P, P, c.c_uint)
get_service = bind(libsecret, "secret_service_get_sync", P, I, P, P)
search = bind(libsecret, "secret_service_search_sync", P, P, P, P, I, P, P)
get_collection = bind(libsecret, "secret_collection_for_alias_sync", P, P, S, I, P, P)
clear = bind(libsecret, "secret_service_clear_sync", I, P, P, P, P, P)
create_item = bind(libsecret, "secret_item_create_sync", P, P, P, P, S, P, I, P, P)
new_value = bind(libsecret, "secret_value_new", P, S, c.c_ssize_t, S)
item_secret = bind(libsecret, "secret_item_get_secret", P, P)
get_value = bind(libsecret, "secret_value_get", P, P, P)

# https://gnome.pages.gitlab.gnome.org/libsecret/flags.SearchFlags.html
ALL, UNLOCK, LOAD_SECRETS = 2, 4, 8
# https://gnome.pages.gitlab.gnome.org/libsecret/flags.ItemCreateFlags.html
SECRET_ITEM_CREATE_NONE = 0


def required(pointer):
    if not pointer:
        sys.exit(1)
    return pointer


def main():
    _, action, service, account, label = sys.argv
    service = service.encode()
    account = account.encode()
    api = required(get_service(0, None, None))
    attrs = required(table(glib.g_str_hash, glib.g_str_equal))
    insert(attrs, b"service", service)
    insert(attrs, b"account", account)
    # Include matches in locked collections. Ambiguity and service errors
    # must never be treated as permission to create another key.
    flags = {"create": ALL, "delete": ALL | UNLOCK, "read": ALL | UNLOCK | LOAD_SECRETS}[action]

    def find():
        error = P()
        found = search(api, None, attrs, flags, None, c.byref(error))
        if error:
            sys.exit(1)
        return found

    items = find()
    if action == "create":
        if items:
            sys.exit(1)
        key = sys.stdin.buffer.read(65)
        if not re.fullmatch(b"[0-9a-f]{64}", key):
            sys.exit(1)
        collection = required(get_collection(api, b"default", 0, None, None))
        value = required(new_value(key, len(key), b"text/plain"))
        required(create_item(collection, None, attrs, label.encode(), value,
                             SECRET_ITEM_CREATE_NONE, None, None))
        # The caller checks uniqueness and key equality in a fresh process.
        return
    if not items:
        sys.exit(3)
    if action == "delete":
        # This removes unlocked items only, so what counts is that none is left.
        clear(api, None, attrs, None, None)
        sys.exit(1 if find() else 0)
    if length(items) != 1:
        sys.exit(1)
    secret = required(item_secret(required(nth(items, 0))))
    size = c.c_size_t()
    raw = required(get_value(secret, c.byref(size)))
    if size.value != 64:
        sys.exit(1)
    sys.stdout.buffer.write(c.string_at(raw, size.value))


if __name__ == "__main__":
    main()
