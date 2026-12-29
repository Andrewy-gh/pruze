package org.example.pruze

import androidx.room.Dao
import androidx.room.Database
import androidx.room.Entity
import androidx.room.Insert
import androidx.room.OnConflictStrategy
import androidx.room.PrimaryKey
import androidx.room.Query
import androidx.room.RoomDatabase

@Entity
internal data class Session(
    val server: String,
    val token: String,
    val metadata: String,
    @PrimaryKey val slot: Int = 1,
)

@Entity
internal data class CachedArticle(@PrimaryKey val id: String, val json: String)

@Entity
internal data class Edit(val json: String, @PrimaryKey(autoGenerate = true) val sequence: Long = 0)

@Dao
internal interface FeedDao {
    @Query("SELECT * FROM Session LIMIT 1")
    suspend fun session(): Session?

    @Insert(onConflict = OnConflictStrategy.REPLACE)
    suspend fun save(session: Session)

    @Query("DELETE FROM Session")
    suspend fun forget()

    @Query("SELECT * FROM CachedArticle")
    suspend fun articles(): List<CachedArticle>

    @Insert(onConflict = OnConflictStrategy.REPLACE)
    suspend fun put(rows: List<CachedArticle>)

    @Query("DELETE FROM CachedArticle WHERE id IN (:ids)")
    suspend fun remove(ids: List<String>)

    @Query("SELECT * FROM Edit ORDER BY sequence")
    suspend fun edits(): List<Edit>

    @Insert
    suspend fun enqueue(edits: List<Edit>)

    @Query("DELETE FROM Edit WHERE sequence <= :through")
    suspend fun confirm(through: Long)
}

@Database(entities = [Session::class, CachedArticle::class, Edit::class], version = 1, exportSchema = false)
internal abstract class FeedDatabase : RoomDatabase() {
    abstract fun feeds(): FeedDao
}
