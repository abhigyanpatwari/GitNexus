import caller_alias, caller_construct, caller_deep, caller_dotted, caller_from, caller_frommod, caller_two_pkgs
caller_dotted.uses_dotted()
caller_alias.uses_alias()
caller_from.uses_from()
caller_frommod.uses_from_module_attr()
caller_two_pkgs.uses_db()
caller_two_pkgs.uses_cache()
caller_deep.uses_deep()
caller_construct.builds()
