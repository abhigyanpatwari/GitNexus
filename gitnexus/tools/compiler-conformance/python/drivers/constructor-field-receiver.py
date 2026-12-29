from knowledge_graph_service import KnowledgeGraphService
from memory_service import ExplicitFieldMemoryService, MemoryService
from test_fixture import exercise_decoy

service = KnowledgeGraphService()
plain = MemoryService(service)
plain.store_memory('store')
plain.archive_memory('archive')
plain.restore_memory('restore')
ExplicitFieldMemoryService(service).ingest_memory('ingest')
exercise_decoy('decoy')
